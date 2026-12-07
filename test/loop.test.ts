import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import * as db from "../src/db/index.ts";
import { defaultPolicy } from "../src/engine/index.ts";
import {
  buildView, EngineLoop, systemClock, type AgentRuntime, type RuntimeRun, type RuntimeStart,
  type Clock, type Delivery, type LoopOptions, type Notifier, type TaskSource,
} from "../src/loop/index.ts";
import { FakeT3CodeTransport, RuntimeError, T3CodeBridge, T3CodeRuntime, T3CodeTransportError } from "../src/runtime/index.ts";
import type { Checkpoint } from "../src/loop/outbox.ts";
import { GitHubRequestError, GitHubTaskSource, StaleTaskSyncError, syncProjectTasks, type TaskSourceBatch } from "../src/task-source/index.ts";
import { readBoardRows } from "../src/server/board-rows.ts";
import { batchCommand } from "../src/server/now-commands.ts";
import { readNow } from "../src/server/now-view.ts";
import { DEFAULT_CHOICES, projectPolicy, projectRulesKey } from "../src/server/settings-data.ts";
import { readSettings } from "../src/server/settings-view.ts";

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);

class FakeClock implements Clock {
  time = 1_000;
  timers = new Map<() => void, number>();
  now = () => this.time;

  at(time: number, wake: () => void) {
    this.timers.set(wake, time);
    return () => { this.timers.delete(wake); };
  }

  advance(ms: number) {
    this.time += ms;
    for (const [wake, time] of this.timers) {
      if (time > this.time) continue;
      this.timers.delete(wake);
      wake();
    }
  }
}

const sent = <T>(value: T): Delivery<T> => ({ state: "sent", value });
const emptyTasks = (): TaskSourceBatch => ({
  cursor: { since: null, validators: {} }, issues: [], unavailable: [], pullRequests: [],
});

class FakeRuntime implements AgentRuntime {
  calls: string[] = [];
  agents = new Map<string, string>();
  sentKeys = new Set<string>();
  statusCalls = 0;
  unclearFix = false;
  onStart?: (request: RuntimeStart, key: string) => Delivery<string> | Promise<Delivery<string>>;
  onLookup?: (key: string) => readonly RuntimeRun[] | Promise<readonly RuntimeRun[]>;
  onCancel?: () => Promise<Delivery>;
  recoverPendingStart?: AgentRuntime["recoverPendingStart"];

  start: AgentRuntime["start"] = async (request) => {
    const { launchKey: key } = request;
    this.calls.push(`${request.resume ? "fix" : "start"}:${key}`);
    const reply = this.onStart ? await this.onStart(request, key) : this.create(key);
    if (this.unclearFix && request.resume) throw new RuntimeError("unclear");
    if (reply.state === "unclear") throw new RuntimeError("unclear");
    if (reply.state === "refused") {
      if (reply.error_class === "resume_unavailable") throw new RuntimeError("permanent", { reason: "resume-unavailable" });
      throw new RuntimeError(reply.error_class === "permanent" ? "permanent" : "refused");
    }
    return { launchKey: key, reference: reply.value };
  };

  create(key: string, ref = `agent-${this.agents.size + 1}`): Delivery<string> {
    assert.equal(this.agents.has(key), false, "the runtime received a second start for one run");
    this.agents.set(key, ref);
    return sent(ref);
  }

  send: AgentRuntime["send"] = async (_handle, message, key) => {
    assert.match(message, /report/);
    this.calls.push(`report:${key}`);
    this.sentKeys.add(key);
  };

  wasSent: AgentRuntime["wasSent"] = async (handle, key) => {
    this.calls.push(`delivered:${handle.launchKey}:${key}`);
    return this.sentKeys.has(key);
  };

  status: AgentRuntime["status"] = async (handle) => {
    this.statusCalls++;
    return { status: "running", id: `active:${handle.launchKey}` };
  };

  observe(launchKey: string, status: RuntimeRun["observation"]["status"] = "running"): RuntimeRun[] {
    const reference = this.agents.get(launchKey);
    return reference === undefined ? [] : [{
      handle: { launchKey, reference }, observation: { status, id: `${status}:${launchKey}` },
    }];
  }

  list: AgentRuntime["list"] = async (key) => {
    this.calls.push(`lookup:${key}`);
    return this.onLookup === undefined ? this.observe(key) : this.onLookup(key);
  };

  async result(): Promise<never> { throw new Error("The loop must consume the run inbox."); }
  health: AgentRuntime["health"] = async () => ({ available: true });
  cancel: AgentRuntime["cancel"] = async (target) => {
    this.calls.push(`cancel:${target.launchKey}`);
    const reply = await this.onCancel?.();
    if (reply?.state === "unclear") throw new RuntimeError("unclear");
    if (reply?.state === "refused") throw new RuntimeError(reply.error_class === "permanent" ? "permanent" : "refused");
    return { workerProcess: "stopped", backgroundProcesses: "unchecked" };
  };
}

function persistReport(conn: db.Db, run: db.RunRow, result: object) {
  const id = randomUUID();
  const late = !db.isOpenRunState(run.state);
  db.writeRunReport(conn, run.id, id, Buffer.alloc(32), result, late);
  db.recordEvent(conn, { kind: late ? "RunReportedLate" : "RunReported", at: 1_000, actor: "agent", card_id: run.card_id, run_id: run.id });
  return id;
}

function fixture(conn: db.Db, clock: FakeClock, limit = 1) {
  const at = clock.now();
  const projectId = db.insertProject(conn, { name: "Example", repo: "example/tasks" }, at);
  const worker = db.insertHost(conn, { name: "worker" }, at, null);
  const review = db.insertHost(conn, { name: "reviewer" }, at, null);
  db.addSlot(conn, worker, "worker", at, null);
  db.addSlot(conn, review, "reviewer", at, null);
  const batchId = db.insertBatch(conn, { project_id: projectId, name: "Batch", parallel_limit: limit }, at);
  const card = (number: number) => db.insertCard(conn, {
    project_id: projectId, source_key: `${number}`, title: `Task ${number}`, url: `https://github.com/example/tasks/issues/${number}`,
  }, at, "test");
  const first = card(1);
  db.addCardToBatch(conn, { batch_id: batchId, card_id: first, position: 0 }, at);
  return { batchId, first, card, worker };
}

function setup(conn: db.Db, clock: FakeClock, runtime: AgentRuntime, options: Partial<LoopOptions> = {}) {
  const errors: unknown[] = [];
  const taskSource: TaskSource = {
    readChanges: async () => emptyTasks(),
    findComment: async () => null,
    postComment: async () => {},
    setLabel: async () => {},
    setState: async () => {},
  };
  const notifier: Notifier = { send: async () => sent(undefined), lookup: async () => ({ state: "not_found" }) };
  const loop = new EngineLoop({
    db: conn, clock, runtime, taskSource, notifier, safetyIntervalMs: 100, retryBaseMs: 10,
    policy: (id) => ({
      ...defaultPolicy(id),
      deadlines: { reserved: 30, starting: 20, unknown: 30, cancel: 25, running: { work: 50, review: 50, fix: 50 } },
    }),
    onError: (error) => { errors.push(error); },
    ...options,
  });
  return { loop, errors, taskSource, notifier };
}

// All port calls settle through promises. Only the fake clock runs timers.
async function drain() {
  for (let step = 0; step < 100; step++) await Promise.resolve();
}

function startBatch(loop: EngineLoop, batchId: number) {
  assert.equal(loop.accept({ type: "BatchCommand", batch_id: batchId, command: "start" }).reason, "applied");
  loop.start();
}

function enqueueTestAlert(conn: db.Db, batchId: number, at: number): number {
  const cause_event_id = db.recordEvent(conn, { kind: "test", at, actor: "test" });
  const need = db.openNeedsOwner(conn, { batch_id: batchId, kind: "batch_stuck", reason: "Test alert", cause_event_id }, at);
  const marker = db.alertDedupeKey(need);
  return db.enqueueOutbox(conn, { kind: "alert", dedupe_key: marker, payload: { need } }, at)!;
}

function running(conn: db.Db, card: number) {
  const run = db.getOpenRun(conn, card);
  assert.equal(run?.state, "running");
  return run!;
}

function report(loop: EngineLoop, run: db.RunRow, result: unknown) {
  const { card_id, launch_key } = run;
  return loop.accept({ type: "RunReported", card_id, launch_key, result });
}

function publicationGitHub(clock: FakeClock) {
  const comments: { id: number; body: string }[] = [];
  const reviews: { id: number; body: string; commit_id: string; state: string; user: { id: number } }[] = [];
  const writes: { path: string; payload: Record<string, unknown>; authorization: string | null }[] = [];
  const remote = {
    comments, reviews, writes, head: SHA1, author: 1, reviewer: 2, status: 200, showReviews: true, showComments: true,
    timeout: undefined as "summary" | "approval" | undefined,
    preflightTimeout: undefined as "summary" | "approval" | undefined,
    pullClosed: false,
  };
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (init?.method === "POST") {
      const payload = JSON.parse(String(init.body)) as Record<string, unknown>;
      writes.push({ path, payload, authorization: new Headers(init.headers).get("authorization") });
      if (path === "/repos/example/tasks/issues/17/comments") {
        const row = { id: 11, body: String(payload.body) };
        comments.push(row);
        return remote.timeout === "summary" ? new Promise<Response>(() => {}) : Response.json(row, { status: 201 });
      }
      assert.equal(path, "/repos/example/tasks/pulls/17/reviews");
      if (remote.status !== 200) return Response.json({ message: "Private provider response" }, { status: remote.status });
      const row = {
        id: 12, body: String(payload.body), commit_id: String(payload.commit_id), state: "APPROVED", user: { id: remote.reviewer },
      };
      reviews.push(row);
      return remote.timeout === "approval" ? new Promise<Response>(() => {}) : Response.json(row);
    }
    if (path === "/user") {
      if (remote.preflightTimeout === "approval") return new Promise<Response>(() => {});
      return Response.json({ id: remote.reviewer });
    }
    if (path === "/repos/example/tasks/pulls/17") {
      return Response.json({
        number: 17, state: remote.pullClosed ? "closed" : "open", merged: false, head: { sha: remote.head }, user: { id: remote.author },
      });
    }
    if (path === "/repos/example/tasks/issues/17/comments") {
      if (remote.preflightTimeout === "summary") return new Promise<Response>(() => {});
      return Response.json(remote.showComments ? comments : []);
    }
    if (path === "/repositories/7/pulls/17/reviews" && url.searchParams.get("page") === "2") {
      return Response.json(remote.showReviews ? reviews : []);
    }
    assert.equal(path, "/repos/example/tasks/pulls/17/reviews");
    return Response.json([], {
      headers: { link: '<https://api.github.com/repositories/7/pulls/17/reviews?page=2>; rel="next"' },
    });
  };
  const taskSource = new GitHubTaskSource("task-credential", { fetch: fetcher, now: clock.now });
  taskSource.readChanges = async () => emptyTasks();
  const reviewer = new GitHubTaskSource("reviewer-credential", { fetch: fetcher, now: clock.now });
  return { remote, taskSource, reviewer };
}

async function startPublicationReview(conn: db.Db, loop: EngineLoop, batchId: number, first: number) {
  startBatch(loop, batchId);
  await drain();
  report(loop, running(conn, first), { pr_number: 17, head_sha: SHA1, summary: "Private work summary" });
  loop.accept({ type: "PullRequestObserved", card_id: first, number: 17, state: "open", head_sha: SHA1 });
  await drain();
  return running(conn, first);
}

function reviewStatuses(conn: db.Db, run: db.RunRow) {
  const snapshot = readNow(conn, readBoardRows(conn), { timezone: "UTC", dayStart: 0, runtimes: [] });
  return snapshot.cards.find((card) => card.id === run.card_id)?.detail.runs.find(({ id }) => id === run.id)?.reviewPublications;
}

test("an accepted changes verdict posts a structured PR summary without a native approval", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first } = fixture(conn, clock);
  const { remote, taskSource, reviewer } = publicationGitHub(clock);
  const { loop, errors } = setup(conn, clock, new FakeRuntime(), {
    taskSource, reviewPublication: { reviewer },
  });
  t.after(async () => { await loop.stop(); conn.close(); });
  const review = await startPublicationReview(conn, loop, batchId, first);
  persistReport(conn, review, {
    verdict: "changes", reviewed_sha: SHA1, findings: [{ severity: "major", title: "Handle an empty list" }],
  });
  loop.wake();
  await drain();
  assert.deepEqual(remote.writes.map((item) => item.path), ["/repos/example/tasks/issues/17/comments"]);
  const { body } = remote.comments[0];
  assert.match(body, /agent review/i);
  assert.match(body, /Changes requested/);
  assert.ok(body.includes(SHA1) && body.includes("Handle an empty list"));
  assert.ok(!body.includes("Private work summary"));
  assert.deepEqual(reviewStatuses(conn, review), [{ kind: "summary", text: "Published on GitHub." }]);
  assert.deepEqual(errors, []);
});

test("GitHub approval uses the reviewer credential and exact head, then a push requires another review", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first } = fixture(conn, clock);
  const { remote, taskSource, reviewer } = publicationGitHub(clock);
  const { loop, errors } = setup(conn, clock, new FakeRuntime(), { taskSource, reviewPublication: { reviewer } });
  t.after(async () => { await loop.stop(); conn.close(); });
  const review = await startPublicationReview(conn, loop, batchId, first);
  report(loop, review, { verdict: "approve", reviewed_sha: SHA1, findings: [] });
  await drain();
  assert.deepEqual(remote.writes.map(({ path, authorization }) => [path, authorization]), [
    ["/repos/example/tasks/issues/17/comments", "Bearer task-credential"],
    ["/repos/example/tasks/pulls/17/reviews", "Bearer reviewer-credential"],
  ]);
  assert.equal(remote.writes[1].payload.event, "APPROVE");
  assert.equal(remote.writes[1].payload.commit_id, SHA1);
  assert.deepEqual(reviewStatuses(conn, review), [
    { kind: "summary", text: "Published on GitHub." }, { kind: "approval", text: "Published on GitHub." },
  ]);
  assert.equal(db.getCard(conn, first)?.stage, "merge", "the existing owner merge decision is still required");
  remote.head = SHA2;
  loop.accept({ type: "PullRequestObserved", card_id: first, number: 17, state: "open", head_sha: SHA2 });
  await drain();
  assert.equal(running(conn, first).base_sha, SHA2);
  assert.equal(db.listOpenNeedsOwner(conn).some(({ kind }) => kind === "ready_to_merge"), false);
  assert.equal(remote.reviews.length, 1);
  assert.deepEqual(errors, []);
});

test("a newer head discovered before the GitHub write skips the approval and starts re-review", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first } = fixture(conn, clock);
  const { remote, taskSource, reviewer } = publicationGitHub(clock);
  const { loop, errors } = setup(conn, clock, new FakeRuntime(), { taskSource, reviewPublication: { reviewer } });
  t.after(async () => { await loop.stop(); conn.close(); });
  const review = await startPublicationReview(conn, loop, batchId, first);
  let completeOldPoll!: (batch: TaskSourceBatch) => void;
  const prior = new Promise<TaskSourceBatch>((resolve) => { completeOldPoll = resolve; });
  const projectId = db.getCard(conn, first)!.project_id;
  const oldPoll = syncProjectTasks(conn, projectId, { readChanges: () => prior }, { at: clock.now() });
  remote.head = SHA2;
  report(loop, review, { verdict: "approve", reviewed_sha: SHA1, findings: [] });
  await drain();
  assert.equal(remote.comments.length, 1, "the summary records the accepted verdict at its reviewed commit");
  assert.ok(remote.comments[0].body.includes(SHA1));
  assert.equal(remote.writes.length, 1);
  assert.equal(running(conn, first).base_sha, SHA2);
  assert.match(reviewStatuses(conn, review)?.[1].text ?? "", /Skipped/);
  completeOldPoll({ ...emptyTasks(), pullRequests: [{ number: 17, state: "open", headSha: SHA1 }] });
  await assert.rejects(oldPoll, StaleTaskSyncError);
  assert.deepEqual(errors, []);
});

test("summary-only publication and skipped or rejected native approvals leave the owner merge decision available", async (t) => {
  for (const scenario of ["summary only", "same as author", "GitHub rejection"] as const) {
    await t.test(scenario, async (t) => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:", { now: clock.now });
      const { batchId, first } = fixture(conn, clock);
      const { remote, taskSource, reviewer } = publicationGitHub(clock);
      if (scenario === "same as author") remote.author = remote.reviewer;
      if (scenario === "GitHub rejection") remote.status = 422;
      const { loop, errors } = setup(conn, clock, new FakeRuntime(), {
        taskSource, reviewPublication: { reviewer: scenario === "summary only" ? undefined : reviewer },
      });
      t.after(async () => { await loop.stop(); conn.close(); });
      const review = await startPublicationReview(conn, loop, batchId, first);
      report(loop, review, { verdict: "approve", reviewed_sha: SHA1, findings: [] });
      await drain();
      const statuses = reviewStatuses(conn, review);
      assert.deepEqual(statuses?.[0], { kind: "summary", text: "Published on GitHub." });
      const approval = statuses?.[1]?.text ?? "";
      if (scenario === "summary only") assert.equal(statuses?.length, 1);
      else assert.match(approval, scenario === "same as author" ? /Skipped.*GitHub.*own pull request/ : /HTTP 422.*Check/);
      assert.ok(db.listOpenNeedsOwner(conn).some(({ kind }) => kind === "ready_to_merge"));
      assert.doesNotMatch(approval, /Private provider response|reviewer-credential/);
      assert.equal(remote.reviews.length, 0);
      assert.equal(remote.writes.length, scenario === "GitHub rejection" ? 2 : 1);
      assert.deepEqual(errors, []);
    });
  }
});

test("a GitHub timeout during preflight allows the unsent artifact to retry", async (t) => {
  for (const kind of ["summary", "approval"] as const) {
    await t.test(kind, async (t) => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:", { now: clock.now });
      const { batchId, first } = fixture(conn, clock);
      const { remote, taskSource, reviewer } = publicationGitHub(clock);
      const { loop, errors } = setup(conn, clock, new FakeRuntime(), { taskSource, reviewPublication: { reviewer }, portTimeoutMs: 10 });
      t.after(async () => { await loop.stop(); conn.close(); });
      const review = await startPublicationReview(conn, loop, batchId, first);
      remote.preflightTimeout = kind;
      report(loop, review, { verdict: "approve", reviewed_sha: SHA1, findings: [] });
      await drain();
      clock.advance(10);
      await drain();
      assert.match(reviewStatuses(conn, review)?.find((status) => status.kind === kind)?.text ?? "", /will try again/);
      assert.equal(kind === "summary" ? remote.comments.length : remote.reviews.length, 0);
      remote.preflightTimeout = undefined;
      clock.advance(10);
      await drain();
      assert.equal(remote.comments.length, 1);
      assert.equal(remote.reviews.length, 1);
      assert.deepEqual(errors, []);
    });
  }
});

test("a closed PR can receive its waiting approval after it reopens at the same commit", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first } = fixture(conn, clock);
  const { remote, taskSource, reviewer } = publicationGitHub(clock);
  const { loop, errors } = setup(conn, clock, new FakeRuntime(), { taskSource, reviewPublication: { reviewer } });
  t.after(async () => { await loop.stop(); conn.close(); });
  const review = await startPublicationReview(conn, loop, batchId, first);
  remote.pullClosed = true;
  report(loop, review, { verdict: "approve", reviewed_sha: SHA1, findings: [] });
  await drain();
  assert.equal(remote.reviews.length, 0);
  assert.match(reviewStatuses(conn, review)?.[1].text ?? "", /if this pull request reopens/);
  remote.pullClosed = false;
  clock.advance(100);
  await drain();
  assert.equal(remote.reviews.length, 1);
  assert.equal(remote.reviews[0].commit_id, SHA1);
  assert.deepEqual(errors, []);
});

test("GitHub timeouts and uncommitted delivery receipts reconcile across restart without a second write", async (t) => {
  for (const interruption of ["summary timeout", "approval timeout", "approval crash"] as const) {
    await t.test(interruption, async (t) => {
      const kind = interruption.startsWith("summary") ? "summary" : "approval";
      const crash = interruption.endsWith("crash");
      const directory = mkdtempSync(join(tmpdir(), "review-publication-"));
      const file = join(directory, "state.db");
      const clock = new FakeClock();
      const { remote, taskSource, reviewer } = publicationGitHub(clock);
      const runtime = new FakeRuntime();
      const options = { taskSource, reviewPublication: { reviewer }, portTimeoutMs: 10 };
      let conn = db.openDatabase(file, { now: clock.now });
      let engine = setup(conn, clock, runtime, {
        ...options,
        checkpoint: (point, row) => {
          if (!crash || point !== "delivery_returned" || row.kind !== "review_approval") return;
          void engine.loop.stop();
          throw new Error("fixture interrupted after GitHub accepted the approval");
        },
      });
      t.after(async () => {
        await engine.loop.stop();
        conn.close();
        rmSync(directory, { force: true, recursive: true });
      });
      const { batchId, first } = fixture(conn, clock);
      const review = await startPublicationReview(conn, engine.loop, batchId, first);
      remote.timeout = crash ? undefined : kind;
      remote.showComments = kind !== "summary";
      remote.showReviews = kind !== "approval";
      report(engine.loop, review, { verdict: "approve", reviewed_sha: SHA1, findings: [] });
      await drain();
      if (!crash) {
        clock.advance(10);
        await drain();
      }
      assert.match(reviewStatuses(conn, review)?.find((status) => status.kind === kind)?.text ?? "",
        crash ? /Publishing/ : /Checking GitHub/);
      assert.equal(remote.comments.length, 1);
      assert.equal(remote.reviews.length, 1);
      await engine.loop.stop();
      conn.close();

      remote.showComments = true;
      remote.showReviews = true;
      if (kind === "approval") remote.reviews[0].state = "DISMISSED";
      clock.advance(100);
      conn = db.openDatabase(file, { now: clock.now });
      if (interruption === "approval timeout") {
        engine = setup(conn, clock, runtime, { ...options, reviewPublication: {} });
        engine.loop.start();
        for (let attempt = 0; attempt < 5; attempt++) {
          await drain();
          clock.advance(100);
        }
        assert.match(reviewStatuses(conn, review)?.[1].text ?? "", /Configure.*reviewer token/);
        await engine.loop.stop();
      }
      engine = setup(conn, clock, runtime, options);
      engine.loop.start();
      await drain();
      assert.equal(remote.writes.length, 2);
      assert.deepEqual(reviewStatuses(conn, review), [
        { kind: "summary", text: "Published on GitHub." }, { kind: "approval", text: "Published on GitHub." },
      ]);
      assert.deepEqual(engine.errors, []);
    });
  }
});

test("start survives a crash at each persistence and delivery boundary", async (t) => {
  const states: Record<Checkpoint, [db.OutboxState, db.RunState, number]> = {
    before_claim: ["pending", "reserved", 0],
    claim_written: ["pending", "reserved", 0],
    claim_committed: ["sending", "starting", 0],
    delivery_returned: ["sending", "starting", 1],
    settlement_written: ["sending", "starting", 1],
    settlement_committed: ["sent", "running", 1],
  };
  for (const [failure, [state, runState, started]] of Object.entries(states)) {
    await t.test(failure, async () => {
      const directory = mkdtempSync(join(tmpdir(), "loop-"));
      const file = join(directory, "state.db");
      const clock = new FakeClock();
      let conn = db.openDatabase(file, { now: clock.now });
      const runtime = new FakeRuntime();
      try {
        const { batchId, first } = fixture(conn, clock);
        const { loop } = setup(conn, clock, runtime, {
          checkpoint: (point, row) => {
            if (point !== failure || row.kind !== "launch") return;
            // Stop this instance before it handles the fault, leaving its last commit for startup recovery.
            void loop.stop();
            throw new Error(failure);
          },
        });
        startBatch(loop, batchId);
        await drain();
        await loop.stop();
        const original = db.getOpenRun(conn, first)!;
        assert.equal(original.state, runState);
        assert.equal(db.getOutboxByKey(conn, `launch:${original.launch_key}`)?.state, state);
        assert.equal(runtime.agents.size, started);
        conn.close();

        conn = db.openDatabase(file, { now: clock.now });
        const restarted = setup(conn, clock, runtime);
        restarted.loop.start();
        await drain();
        await restarted.loop.stop();

        const recovered = running(conn, first);
        assert.equal(runtime.agents.size, 1);
        assert.equal(runtime.calls.filter((call) => call.startsWith("start:")).length, 1);
        assert.equal(db.listOpenLeases(conn).length, 1);
        assert.equal(db.getOutboxByKey(conn, `launch:${recovered.launch_key}`)?.state, "sent");
        assert.equal(db.listCardRuns(conn, first).length, failure === "claim_committed" ? 2 : 1);
        assert.equal(runtime.calls.includes(`lookup:${original.launch_key}`), state === "sending");
        assert.deepEqual(db.listRunHistory(conn, recovered.id).map((r) => r.to_state),
          failure === "delivery_returned" || failure === "settlement_written"
            ? ["reserved", "starting", "unknown", "running"] : ["reserved", "starting", "running"]);
        assert.deepEqual(restarted.errors, []);
      } finally {
        conn.close();
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});

test("an unclear start holds its slot through uncertain lookups and creates a new run only after authoritative absence", async (t) => {
  for (const found of [true, false]) {
    await t.test(found ? "lookup finds the agent" : "lookup confirms absence", async () => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:", { now: clock.now });
      const { batchId, first } = fixture(conn, clock);
      const runtime = new FakeRuntime();
      let firstStart = true;
      let uncertain = true;
      runtime.onStart = (_request, key) => {
        if (!firstStart) return runtime.create(key);
        firstStart = false;
        if (found) runtime.create(key);
        throw new Error("lost reply");
      };
      runtime.onLookup = (key) => {
        if (uncertain) throw new RuntimeError("unclear");
        return runtime.observe(key);
      };
      const { loop, errors } = setup(conn, clock, runtime);
      startBatch(loop, batchId);
      await drain();
      const original = db.getOpenRun(conn, first)!;
      assert.equal(original.state, "unknown");
      assert.deepEqual(runtime.calls, [`start:${original.launch_key}`, `lookup:${original.launch_key}`]);
      assert.equal(db.listOpenLeases(conn).length, 1);
      clock.advance(30);
      await drain();
      assert.equal(db.listOpenNeedsOwner(conn)[0]?.kind, "start_unclear");
      assert.equal(db.listCardRuns(conn, first).length, 1);
      uncertain = false;
      clock.advance(70);
      await drain();
      assert.equal(running(conn, first).id === original.id, found);
      assert.equal(db.getRun(conn, original.id)?.error_class, found ? null : "not_found");
      assert.equal(db.getOutboxByKey(conn, `launch:${original.launch_key}`)?.state, found ? "sent" : "failed");
      assert.equal(runtime.agents.size, 1);
      assert.equal(runtime.calls.filter((call) => call === `start:${original.launch_key}`).length, 1);
      assert.deepEqual(errors, []);
      await loop.stop();
      conn.close();
    });
  }
});

test("event and deadline wakes run before the safety interval, which recovers a missed report", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const { loop, errors } = setup(conn, clock, runtime);
  loop.start();
  await drain();
  assert.equal(runtime.calls.length, 0);
  loop.accept({ type: "BatchCommand", batch_id: batchId, command: "start" });
  await drain();
  const work = running(conn, first);
  assert.equal(runtime.statusCalls, 0);
  assert.equal(Math.min(...clock.timers.values()), work.deadline_at);
  clock.advance(50);
  await drain();
  assert.equal(db.listOpenNeedsOwner(conn)[0]?.kind, "run_overdue");
  assert.equal(runtime.statusCalls, 0);
  persistReport(conn, work, { pr_number: 2, head_sha: SHA1, summary: "Work finished" });
  clock.advance(50);
  await drain();
  assert.equal(db.getRun(conn, work.id)?.state, "succeeded");
  assert.equal(db.getOpenRun(conn, first), undefined);
  loop.accept({ type: "PullRequestObserved", card_id: first, number: 2, state: "open", head_sha: SHA1 });
  await drain();
  assert.equal(db.getOpenRun(conn, first)?.kind, "review");
  assert.equal(db.listOpenNeedsOwner(conn).length, 0);
  assert.deepEqual(errors, []);
  await loop.stop();
  assert.equal(clock.timers.size, 0);
  conn.close();
});

test("E21: a fix closes and waits for the published head, with all four owner choices", async (t) => {
  for (const option of ["check_publication", "rerun_fix", "hold", "review_current_head"] as const) {
    await t.test(option, async (t) => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:", { now: clock.now });
      const { batchId, first } = fixture(conn, clock);
      const runtime = new FakeRuntime();
      const prompts = new Map<string, string>();
      runtime.onStart = (request, key) => {
        prompts.set(key, request.prompt);
        return runtime.create(key, request.resume?.reference);
      };
      const policy = (id: string) => ({
        ...defaultPolicy(id), max_fix_rounds: 1, max_attempts: { work: 1, review: 1, fix: 1 },
        deadlines: { ...defaultPolicy(id).deadlines, unknown: 30 },
      });
      const initial = setup(conn, clock, runtime, { policy, safetyIntervalMs: 40 });
      let { loop } = initial;
      const { errors, taskSource } = initial;
      t.after(async () => { await loop.stop(); conn.close(); });
      startBatch(loop, batchId);
      await drain();
      const work = running(conn, first);
      assert.match(prompts.get(work.launch_key)!, /Push your commit to your work branch.*full pushed head/);
      report(loop, work, { pr_number: 1, head_sha: SHA1, summary: "Initial work" });
      await drain();
      assert.equal(db.getOpenRun(conn, first), undefined, "the work report is not a PR observation");
      loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA1 });
      await drain();
      const review = running(conn, first);
      persistReport(conn, review, { verdict: "changes", reviewed_sha: SHA1, findings: [{ severity: "major", title: "Handle empty input" }] });
      // Simulate the recorded finding that normally comes from report intake.
      const findingId = db.addFinding(conn, { run_id: review.id, severity: "major", title: "Handle empty input" }, clock.now());
      loop.wake();
      await drain();
      const fix = running(conn, first);
      assert.match(prompts.get(fix.launch_key)!, /Pull request: #1/);
      assert.match(prompts.get(fix.launch_key)!, /Push your fix commit to that branch before reporting.*full pushed head/);
      report(loop, fix, { head_sha: SHA2, addressed: [findingId] });
      await drain();
      assert.equal(db.getRun(conn, fix.id)?.state, "succeeded");
      assert.equal(db.getOpenLease(conn, fix.id), undefined);
      assert.equal(db.getCard(conn, first)?.stage, "fix");
      assert.equal(db.getCard(conn, first)?.head_sha, SHA1);
      assert.equal(db.listFindings(conn, review.id)[0]?.fixed_by_run_id, null);
      assert.equal(db.getOpenRun(conn, first), undefined);
      assert.equal(db.listOpenNeedsOwner(conn).length, 0);
      const otherHead = "3".repeat(40);
      loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: otherHead });
      await drain();
      assert.equal(db.getOpenRun(conn, first), undefined);
      assert.equal(db.getCard(conn, first)?.head_sha, otherHead);

      clock.advance(29);
      await drain();
      assert.equal(db.listOpenNeedsOwner(conn).length, 0);
      clock.advance(1);
      await drain();
      const need = db.listOpenNeedsOwner(conn)[0]!;
      assert.equal(need?.kind, "fix_not_published");
      assert.equal(need.run_id, fix.id);
      assert.ok(need.reason.includes(SHA2));
      assert.deepEqual(JSON.parse(need.options!), ["check_publication", "rerun_fix", "hold", "review_current_head"]);
      const decidedBy = option === "review_current_head" ? db.insertUser(conn, "operator", clock.now()) : null;
      assert.equal(loop.accept({ type: "OwnerDecision", need_id: need.id, option, pull_request: { number: 1, headSha: otherHead }, user_id: decidedBy }).reason, "applied");
      await drain();

      if (option === "rerun_fix") {
        assert.equal(running(conn, first).kind, "fix");
        assert.equal(running(conn, first).attempt, 2);
      } else if (option === "review_current_head") {
        assert.equal(running(conn, first).base_sha, otherHead);
        assert.equal(db.listFindings(conn, review.id)[0]?.fixed_by_run_id, null);
      } else {
        assert.equal(db.getOpenRun(conn, first), undefined);
        if (option === "check_publication") {
          assert.equal(db.getCard(conn, first)?.publication_deadline_at, clock.now() + 30);
          // The ordinary source poll supplies the matching observation after the owner asks to check again.
          taskSource.readChanges = async () => ({
            ...emptyTasks(), pullRequests: [{ number: 1, state: "open", headSha: SHA2 }],
          });
          clock.advance(10);
          await drain();
        } else {
          assert.equal(db.getCard(conn, first)?.hold, "blocked");
          const owner = db.insertUser(conn, "operator", clock.now());
          loop.accept({ type: "ReleaseHold", card_id: first, user_id: owner });
          await loop.stop();
          const restarted = setup(conn, clock, runtime, { policy });
          loop = restarted.loop;
          loop.start();
          await drain();
          clock.advance(30);
          await drain();
          const reopened = db.listOpenNeedsOwner(conn).find((entry) => entry.kind === "fix_not_published")!;
          assert.ok(reopened.id > need.id);
          assert.equal(reopened.run_id, fix.id);
          loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA2 });
          await drain();
          assert.deepEqual(restarted.errors, []);
        }
        assert.equal(running(conn, first).base_sha, SHA2);
        assert.equal(db.listFindings(conn, review.id)[0]?.fixed_by_run_id, fix.id);
      }
      assert.deepEqual(errors, []);
    });
  }
});

test("E23: a missing work PR reopens its owner entry after release and loop restart", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const initial = setup(conn, clock, runtime);
  let active = initial.loop;
  t.after(async () => { await active.stop(); conn.close(); });
  startBatch(active, batchId);
  await drain();
  const work = running(conn, first);
  report(active, work, { pr_number: 51, head_sha: SHA1, summary: "Work report" });
  await drain();
  assert.equal(db.getCard(conn, first)?.stage, "working");
  assert.equal(db.getCard(conn, first)?.publication_deadline_at, clock.now() + 30);
  assert.equal(db.getRun(conn, work.id)?.state, "succeeded");
  assert.equal(db.getOpenLease(conn, work.id), undefined);
  assert.equal(db.getCard(conn, first)?.pr_number, null);
  assert.equal(db.getOpenRun(conn, first), undefined);
  clock.advance(30);
  await drain();
  const need = db.listOpenNeedsOwner(conn).find((entry) => entry.kind === "pr_not_observed")!;
  assert.ok(need.reason.includes("#51") && need.reason.includes(SHA1));
  assert.equal(active.accept({ type: "OwnerDecision", need_id: need.id, option: "hold", pull_request: { number: 51, headSha: null }, user_id: null }).reason, "applied");
  const owner = db.insertUser(conn, "operator", clock.now());
  assert.equal(active.accept({ type: "ReleaseHold", card_id: first, user_id: owner }).reason, "applied");
  const deadline = db.getCard(conn, first)?.publication_deadline_at;
  assert.equal(deadline, clock.now() + 30);
  await active.stop();
  const restarted = setup(conn, clock, runtime);
  active = restarted.loop;
  active.start();
  await drain();
  clock.advance(deadline! - clock.now());
  await drain();
  const reopened = db.listOpenNeedsOwner(conn).find((entry) => entry.kind === "pr_not_observed")!;
  assert.ok(reopened.id > need.id);
  assert.equal(reopened.run_id, work.id);
  assert.equal(db.getCard(conn, first)?.publication_deadline_at, null);
  assert.equal(active.accept({ type: "OwnerDecision", need_id: reopened.id, option: "rerun_work", pull_request: { number: 51, headSha: null }, user_id: null }).reason, "applied");
  await drain();
  assert.equal(running(conn, first).kind, "work");
  assert.deepEqual([...initial.errors, ...restarted.errors], []);
});

test("E25: a work report needs GitHub proof or explicit owner adoption to attach a PR", async (t) => {
  for (const containsCommit of [true, false]) {
    await t.test(containsCommit ? "verified ancestry" : "unverified ancestry", async (t) => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:", { now: clock.now });
      const { batchId, first } = fixture(conn, clock);
      const runtime = new FakeRuntime();
      const { loop, errors, taskSource } = setup(conn, clock, runtime, {
        safetyIntervalMs: 10,
      });
      t.after(async () => { await loop.stop(); conn.close(); });
      startBatch(loop, batchId);
      await drain();
      report(loop, running(conn, first), { pr_number: 17, head_sha: SHA1, summary: "Work report" });
      taskSource.readChanges = async (_repo, _cursor, targets) => {
        assert.deepEqual(targets.reportedPullRequests, [{ number: 17, commit: SHA1 }]);
        return { ...emptyTasks(), reportedPullRequests: [{
          number: 17, commit: SHA1, containsCommit, pull: { number: 17, state: "open", headSha: SHA2 },
        }] };
      };
      clock.advance(10);
      await drain();
      if (!containsCommit) {
        assert.equal(db.getCard(conn, first)?.pr_number, null);
        assert.equal(db.getOpenRun(conn, first), undefined);
        clock.advance(20);
        await drain();
        const need = db.listOpenNeedsOwner(conn).find((entry) => entry.kind === "pr_not_observed")!;
        assert.ok(need);
        assert.equal(loop.accept({ type: "OwnerDecision", need_id: need.id, option: "review_current_head", pull_request: { number: 17, headSha: SHA2 }, user_id: db.insertUser(conn, "operator", clock.now()) }).reason, "applied");
        await drain();
      }
      assert.equal(db.getCard(conn, first)?.pr_number, 17);
      assert.equal(running(conn, first).base_sha, SHA2);
      assert.deepEqual(errors, []);
    });
  }
});

test("E24: wrong-commit reports spend attempts and authentic stale verdicts reach a separate cap", async (t) => {
  for (const mismatch of [true, false]) {
    await t.test(mismatch ? "reported a different commit" : "reported the sent commit", async (t) => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:", { now: clock.now });
      const { batchId, first } = fixture(conn, clock);
      const runtime = new FakeRuntime();
      const { loop, errors } = setup(conn, clock, runtime);
      t.after(async () => { await loop.stop(); conn.close(); });
      startBatch(loop, batchId);
      await drain();
      report(loop, running(conn, first), { pr_number: 1, head_sha: SHA1, summary: "Work report" });
      loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA1 });
      await drain();
      for (let i = 0; i < (mismatch ? 2 : 3); i++) {
        const review = running(conn, first);
        const moved = String(i + 2).repeat(40);
        loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: moved });
        report(loop, review, { verdict: "approve", reviewed_sha: mismatch ? moved : review.base_sha, findings: [] });
        await drain();
        assert.equal(db.getRun(conn, review.id)?.state, mismatch ? "failed" : "succeeded");
        assert.equal(db.getRun(conn, review.id)?.error_class, mismatch ? "review_commit_mismatch" : "stale_commit");
        assert.equal(db.getCard(conn, first)?.stage, "review");
      }
      assert.equal(db.listOpenNeedsOwner(conn)[0]?.kind, mismatch ? "attempts_used" : "review_head_churn");
      assert.equal(db.getOpenRun(conn, first), undefined);
      if (!mismatch) {
        const need = db.listOpenNeedsOwner(conn)[0]!;
        assert.equal(loop.accept({ type: "OwnerDecision", need_id: need.id, option: "retry_review", user_id: null }).reason, "applied");
        await drain();
        assert.equal(running(conn, first).base_sha, "4".repeat(40));
      }
      assert.deepEqual(errors, []);
    });
  }
});

test("a review starts with the project's reviewer model instead of the global model", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const projectId = db.getCard(conn, first)!.project_id;
  db.setSetting(conn, projectRulesKey(projectId), {
    parallelLimit: 1, maxFixRounds: 3, workModel: "default", reviewModel: "codex/project-reviewer",
  }, clock.now(), null);
  db.setCardStage(conn, first, { stage: "review", waiting_on: "agent", at: clock.now(), actor: "test" });
  db.setCardPullRequest(conn, first, { pr_number: 1, head_sha: SHA1 });

  const runtime = new FakeRuntime();
  const models: RuntimeStart["model"][] = [];
  runtime.onStart = (request, key) => { models.push(request.model); return runtime.create(key); };
  const { loop, errors } = setup(conn, clock, runtime, { policy: (id, project) => {
    const base = defaultPolicy(id);
    base.routing.review.model = "codex/global-reviewer";
    return projectPolicy(conn, base, project);
  } });
  t.after(async () => { await loop.stop(); conn.close(); });
  loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA1 });
  startBatch(loop, batchId);
  await drain();

  assert.equal(running(conn, first).kind, "review");
  assert.deepEqual(models.map((model) => model?.name), ["project-reviewer"]);
  assert.deepEqual(errors, []);
});

test("partial project rules inherit the global reviewer for initial and replacement reviews", async (t) => {
  for (const replacement of [false, true]) {
    await t.test(replacement ? "replacement review" : "initial review", async (t) => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:");
      const { batchId, first } = fixture(conn, clock);
      const projectId = db.getCard(conn, first)!.project_id;
      const partial = { parallelLimit: 1, maxFixRounds: 3, workModel: "default" };
      db.setSetting(conn, projectRulesKey(projectId), replacement
        ? { ...partial, reviewModel: "codex/project-reviewer" } : partial, clock.now(), null);

      const runtime = new FakeRuntime();
      const models: RuntimeStart["model"][] = [];
      runtime.onStart = (request, key) => { models.push(request.model); return runtime.create(key); };
      const { loop, errors } = setup(conn, clock, runtime, { policy: (id, project) => {
        const base = defaultPolicy(id);
        base.routing.review.model = "codex/global-reviewer";
        return projectPolicy(conn, base, project);
      } });
      t.after(async () => { await loop.stop(); conn.close(); });
      startBatch(loop, batchId);
      await drain();
      report(loop, running(conn, first), { pr_number: 1, head_sha: SHA1, summary: "Initial work" });
      loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA1 });
      await drain();
      if (replacement) {
        report(loop, running(conn, first), { verdict: "approve", reviewed_sha: SHA1, findings: [] });
        await drain();
        assert.equal(db.getCard(conn, first)?.stage, "merge");
        db.setSetting(conn, projectRulesKey(projectId), partial, clock.now(), null);
        loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA2 });
        await drain();
      }

      assert.equal(models.at(-1)?.name, "global-reviewer");
      const review = running(conn, first);
      assert.equal(review.kind, "review");
      assert.equal(review.base_sha, replacement ? SHA2 : SHA1);
      assert.deepEqual(errors, []);
    });
  }
});

test("E17: a queued review is cancelled before dispatch when the observed head changes", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  let previous: db.RunRow | undefined;
  const { loop, errors } = setup(conn, clock, runtime, {
    checkpoint: (point, row) => {
      if (point !== "before_claim" || row.run_id === null || previous !== undefined) return;
      const run = db.getRun(conn, row.run_id)!;
      if (run.kind !== "review") return;
      previous = run;
      loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA2 });
    },
  });
  t.after(async () => { await loop.stop(); conn.close(); });
  startBatch(loop, batchId);
  await drain();
  report(loop, running(conn, first), { pr_number: 1, head_sha: SHA1, summary: "Initial work" });
  loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA1 });
  await drain();
  assert.equal(previous?.base_sha, SHA1);
  assert.equal(db.getRun(conn, previous!.id)?.error_class, "stale_commit");
  assert.equal(runtime.agents.has(previous!.launch_key), false);
  assert.equal(running(conn, first).base_sha, SHA2);
  assert.deepEqual(errors, []);
});

test("a fix round takes the last place before a new card; batch completion waits for the last run to close", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first, card } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const { loop, errors } = setup(conn, clock, runtime);
  startBatch(loop, batchId);
  await drain();
  report(loop, running(conn, first), { pr_number: 1, head_sha: SHA1, summary: "First version" });
  loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA1 });
  await drain();
  const review = running(conn, first);
  assert.equal(review.kind, "review");
  const second = card(2);
  runtime.unclearFix = true;
  loop.accept({ type: "BatchCommand", batch_id: batchId, command: "add", card_id: second });
  report(loop, review, {
    reviewed_sha: SHA1, verdict: "changes", findings: [{ severity: "major", title: "Handle the empty list" }],
  });
  await drain();
  const fix = running(conn, first);
  assert.equal(fix.kind, "fix");
  assert.ok(runtime.calls.includes(`fix:${fix.launch_key}`));
  assert.equal(runtime.calls.filter((call) => call === `fix:${fix.launch_key}`).length, 1);
  assert.ok(runtime.calls.includes(`lookup:${fix.launch_key}`));
  assert.equal(db.listCardRuns(conn, second).length, 0);
  assert.equal(db.listOpenLeases(conn).length, 1);

  report(loop, fix, { head_sha: SHA2, addressed: [db.listFindings(conn, review.id)[0]!.id] });
  loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA2 });
  await drain();
  report(loop, running(conn, first), { reviewed_sha: SHA2, verdict: "approve", findings: [] });
  await drain();
  assert.equal(db.getCard(conn, first)?.stage, "merge");
  const work = running(conn, second);
  assert.equal(db.listOpenLeases(conn).length, 1);
  loop.accept({ type: "PullRequestObserved", card_id: first, state: "merged", number: 1, head_sha: SHA2 });
  assert.equal(db.getBatch(conn, batchId)?.state, "running");

  let confirm!: (result: Delivery) => void;
  runtime.onCancel = () => new Promise((resolve) => { confirm = resolve; });
  loop.accept({ type: "PullRequestObserved", card_id: second, state: "merged", number: 2, head_sha: SHA1 });
  await drain();
  assert.ok(runtime.calls.includes(`cancel:${work.launch_key}`));
  assert.deepEqual(db.listBatchCards(conn, batchId).map((m) => m.state), ["finished", "active"]);
  assert.equal(db.getBatch(conn, batchId)?.state, "running");
  assert.equal(db.listOpenLeases(conn).length, 1);

  confirm(sent(undefined));
  await drain();
  await loop.stop();
  assert.deepEqual(db.listBatchCards(conn, batchId).map((m) => m.state), ["finished", "finished"]);
  assert.equal(db.getBatch(conn, batchId)?.state, "done");
  assert.equal(db.listOpenLeases(conn).length, 0);
  assert.deepEqual(errors, []);
  conn.close();
});

test("two batches share one worker slot and a replayed older observation does not nudge again", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first, card } = fixture(conn, clock, 2);
  const second = card(2);
  const otherBatch = db.insertBatch(conn, {
    name: "Other", project_id: db.getCard(conn, first)!.project_id, parallel_limit: 2,
  }, clock.now());
  db.addCardToBatch(conn, { batch_id: otherBatch, card_id: second, position: 0 }, clock.now());
  const runtime = new FakeRuntime();
  const { loop, errors } = setup(conn, clock, runtime);
  loop.accept({ type: "BatchCommand", batch_id: otherBatch, command: "start" });
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  assert.equal(db.getOpenRun(conn, second), undefined);
  assert.equal(db.listOpenNeedsOwner(conn).length, 0);

  const idle = { type: "RunObserved", run_id: run.id, observation_id: "idle", status: "idle" } as const;
  loop.accept(idle);
  loop.accept({ ...idle, observation_id: "active", status: "active" });
  assert.equal(loop.accept(idle).reason, "duplicate");
  await drain();
  assert.equal(db.getRun(conn, run.id)?.nudges, 1);
  assert.equal(runtime.calls.filter((call) => call.startsWith("report:")).length, 1);
  assert.deepEqual(buildView(conn, { cardId: first }).runs[0]!.observation_ids, ["idle", "active"]);
  assert.equal(reviewReportConflict(), "pr_conflict");
  assert.equal(db.getRun(conn, run.id)?.error_class, "pr_conflict");
  assert.equal(db.getCard(conn, first)?.pr_number, null);
  assert.equal(db.getCard(conn, second)?.pr_number, 7);
  await drain();
  assert.equal(db.listOpenLeases(conn).length, 1);
  assert.deepEqual(errors, []);
  await loop.stop();
  conn.close();

  function reviewReportConflict() {
    loop.accept({ type: "PullRequestObserved", card_id: second, state: "open", number: 7, head_sha: SHA1 });
    report(loop, run, { pr_number: 7, head_sha: SHA1, summary: "Conflicting branch" });
    return loop.accept({ type: "PullRequestObserved", card_id: first, state: "open", number: 7, head_sha: SHA1 }).reason;
  }
});

test("status actions look up unclear delivery, back off, and stop at the delivery limit", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const { loop, errors, taskSource } = setup(conn, clock, runtime, { maxOutboxAttempts: 2 });
  const calls: string[] = [];
  taskSource.postComment = async (_repo, _issue, _body, key) => {
    assert.equal(db.getOutboxByKey(conn, key)?.state, "sending");
    calls.push(`post:${key}`);
    if (key.endsWith(":missing")) throw new GitHubRequestError(429);
    throw new Error("lost response");
  };
  taskSource.findComment = async (_repo, _issue, key) => {
    calls.push(`lookup:${key}`);
    return key.endsWith(":found") ? 42 : null;
  };
  const found = loop.enqueueStatus(first, "found", { kind: "comment", body: "Work started" })!;
  const missing = loop.enqueueStatus(first, "missing", { kind: "comment", body: "Review started" })!;
  assert.equal(loop.enqueueStatus(first, "missing", { kind: "comment", body: "Different text" }), null);
  loop.start();
  await drain();
  assert.equal(db.getOutbox(conn, found)?.state, "sent");
  assert.equal(db.getOutbox(conn, missing)?.state, "pending");
  assert.equal(calls.length, 3);
  clock.advance(9);
  await drain();
  assert.equal(calls.length, 3);
  clock.advance(1);
  await drain();
  const key = `task:${first}:missing`;
  assert.deepEqual(calls.filter((call) => call.endsWith(key)), [`post:${key}`, `post:${key}`]);
  assert.equal(db.getOutbox(conn, missing)?.state, "failed");
  assert.equal(db.getOutbox(conn, missing)?.attempts, 2);
  assert.deepEqual(errors, []);
  await loop.stop();
  conn.close();
});

test("the task-source safety check supplies the awaiting-PR hook and commits its fact with the cursor", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const { loop, errors, taskSource } = setup(conn, clock, runtime);
  startBatch(loop, batchId);
  await drain();
  report(loop, running(conn, first), { pr_number: 1, head_sha: SHA1, summary: "Work finished" });
  loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA1 });
  await drain();
  report(loop, running(conn, first), { reviewed_sha: SHA1, verdict: "approve", findings: [] });
  loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "closed", head_sha: SHA1 });
  const closed = db.listOpenNeedsOwner(conn).find((need) => need.kind === "pr_closed")!;
  loop.accept({ type: "OwnerDecision", need_id: closed.id, option: "continue_new_pr", pull_request: { number: 1, headSha: SHA1 }, user_id: null });
  await drain();
  assert.deepEqual(db.listOpenNeedsOwner(conn).map((need) => need.kind), ["awaiting_pr"]);

  const batches: string[][] = [];
  taskSource.readChanges = async (_repo, _cursor, targets) => {
    batches.push([...(targets.headCommits ?? [])]);
    return { ...emptyTasks(), replacements: [{ commit: SHA1, number: 3, state: "open", headSha: SHA1 }] };
  };
  clock.advance(100);
  await drain();
  assert.deepEqual(batches, [[SHA1]]);
  assert.equal(db.getCard(conn, first)?.pr_number, 3);
  assert.deepEqual(db.listOpenNeedsOwner(conn).map((need) => need.kind), ["ready_to_merge"]);
  assert.equal(db.listCardHistory(conn, first).filter((e) => e.kind === "PullRequestObserved" && e.actor === "github").length, 1);
  assert.deepEqual(errors, []);
  await loop.stop();
  conn.close();
});

for (const unavailable of [false, true]) {
  test(unavailable ? "owner Retry launches from the PR head after the thread is unavailable"
    : "owner Retry creates a new fix send after a permanent refusal of the first send", async (t) => {
    const clock = new FakeClock();
    const conn = db.openDatabase(":memory:", { now: clock.now });
    const { batchId, first } = fixture(conn, clock);
    const runtime = new FakeRuntime();
    const { loop, errors } = setup(conn, clock, runtime);
    t.after(async () => {
      await loop.stop();
      conn.close();
    });
    startBatch(loop, batchId);
    await drain();
    const work = running(conn, first);
    report(loop, work, { pr_number: 1, head_sha: SHA1, summary: "First version" });
    loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA1 });
    await drain();
    const review = running(conn, first);
    const findings = [{ severity: "major", title: "Handle the empty list" }];
    if (unavailable) {
      runtime.onStart = () => ({ state: "unclear" });
      runtime.onLookup = () => { throw new RuntimeError("permanent", {
        reason: "resume-unavailable", retainedStartRefusal: true,
      }); };
    } else {
      runtime.onStart = () => ({ state: "refused", error_class: "permanent" });
    }
    report(loop, review, { reviewed_sha: SHA1, verdict: "changes", findings });
    await drain();

    const failed = db.listCardRuns(conn, first).find((run) => run.kind === "fix")!;
    const oldSend = db.getOutboxByKey(conn, `send:${failed.launch_key}`)!;
    assert.equal(failed.error_class, unavailable ? "refused_resume_unavailable" : "refused_permanent");
    assert.equal(oldSend.state, "failed");
    const [need] = db.listOpenNeedsOwner(conn);
    assert.equal(need?.kind, "run_failed");
    assert.equal(need.run_id, failed.id);

    let retryRequest: RuntimeStart | undefined;
    runtime.onLookup = undefined;
    runtime.onStart = (request, key) => {
      retryRequest = request;
      return runtime.create(key);
    };
    const owner = db.insertUser(conn, "owner", clock.now());
    assert.equal(loop.accept({ type: "OwnerDecision", need_id: need.id, option: "retry", user_id: owner }).reason, "applied");
    await drain();
    const fix = running(conn, first);
    assert.equal(fix.kind, "fix");
    assert.equal(fix.attempt, failed.attempt + 1);
    assert.notEqual(fix.launch_key, failed.launch_key);
    const newSend = db.getOutboxByKey(conn, `${unavailable ? "launch" : "send"}:${fix.launch_key}`);
    assert.equal(newSend?.state, "sent");
    assert.equal(db.getOutbox(conn, oldSend.id)?.state, "failed");
    assert.deepEqual(JSON.parse(newSend.payload).findings, JSON.parse(oldSend.payload).findings);
    assert.deepEqual(retryRequest?.resume, unavailable ? undefined : { launchKey: work.launch_key, reference: work.external_ref });
    assert.deepEqual(retryRequest?.worktree, unavailable ? { base: SHA1 } : undefined);
    assert.match(retryRequest?.prompt ?? "", /Handle the empty list/);
    assert.deepEqual(errors, []);
  });
}

test("an invisible fix reaches its start deadline, recovers the same key and a queued turn reaches its run deadline", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const { loop, errors } = setup(conn, clock, runtime);
  t.after(async () => {
    await loop.stop();
    conn.close();
  });
  startBatch(loop, batchId);
  await drain();
  const work = running(conn, first);
  report(loop, work, { pr_number: 1, head_sha: SHA1, summary: "First version" });
  loop.accept({ type: "PullRequestObserved", card_id: first, number: 1, state: "open", head_sha: SHA1 });
  await drain();
  const review = running(conn, first);
  runtime.onStart = () => ({ state: "unclear" });
  runtime.onLookup = () => { throw new RuntimeError("unclear"); };
  report(loop, review, {
    reviewed_sha: SHA1, verdict: "changes", findings: [{ severity: "major", title: "Address the finding" }],
  });
  await drain();
  const fix = db.getOpenRun(conn, first)!;
  assert.equal(fix.state, "unknown");
  clock.advance(30);
  await drain();
  assert.ok(db.listOpenNeedsOwner(conn).some((need) => need.kind === "start_unclear"));

  runtime.recoverPendingStart = async (request) => {
    assert.equal(request.launchKey, fix.launch_key);
    assert.deepEqual(request.resume, { launchKey: work.launch_key, reference: work.external_ref });
    const reference = "resumed-fix";
    runtime.create(request.launchKey, reference);
    return { launchKey: request.launchKey, reference };
  };
  runtime.status = async () => ({ status: "queued", id: "queued-fix" });
  clock.advance(100);
  await drain();
  assert.equal(running(conn, first).id, fix.id);
  assert.equal(db.listOpenNeedsOwner(conn).length, 0);
  clock.advance(50);
  await drain();
  assert.equal(db.listOpenNeedsOwner(conn).find((need) => need.kind === "run_overdue")?.run_id, fix.id);
  assert.equal(running(conn, first).id, fix.id);
  assert.equal(runtime.calls.filter((call) => call === `fix:${fix.launch_key}`).length, 1);
  assert.equal(db.listCardRuns(conn, first).filter((run) => run.kind === "fix").length, 1);
  assert.deepEqual(errors, []);
});

test("a definite late refusal keeps its error class and does not start again", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  let refuse!: (delivery: Delivery<string>) => void;
  runtime.onStart = () => new Promise((resolve) => { refuse = resolve; });
  const { loop, errors } = setup(conn, clock, runtime);
  startBatch(loop, batchId);
  await drain();
  const starting = db.getOpenRun(conn, first)!;
  clock.advance(20);
  await drain();
  assert.equal(db.getRun(conn, starting.id)?.state, "unknown");
  assert.equal(db.listOpenNeedsOwner(conn)[0]?.kind, "start_unclear");
  refuse({ state: "refused", error_class: "permanent" });
  await drain();
  assert.equal(db.getRun(conn, starting.id)?.error_class, "refused_permanent");
  assert.equal(db.listOpenNeedsOwner(conn)[0]?.kind, "run_failed");
  assert.equal(runtime.calls.length, 1);
  assert.deepEqual(errors, []);
  await loop.stop();
  conn.close();
});

test("a reserved run that expires before the sender can take it is never delivered", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const notifier: Notifier = {
    send: () => new Promise((resolve) => { unblock = resolve; }),
    lookup: async () => ({ state: "not_found" }),
  };
  let unblock!: (result: Delivery) => void;
  const { loop, errors } = setup(conn, clock, runtime, { notifier });
  enqueueTestAlert(conn, batchId, clock.now());
  startBatch(loop, batchId);
  await drain();
  const reserved = db.getOpenRun(conn, first)!;
  assert.equal(reserved.state, "reserved");
  assert.throws(() => setup(conn, clock, runtime).loop.start(), /already has a running engine loop/);
  clock.advance(30);
  await drain();
  assert.equal(db.getRun(conn, reserved.id)?.error_class, "not_sent");
  unblock(sent(undefined));
  await drain();
  const retried = running(conn, first);
  assert.notEqual(retried.id, reserved.id);
  assert.deepEqual(runtime.calls, [`start:${retried.launch_key}`]);
  assert.equal(db.getOutboxByKey(conn, `launch:${reserved.launch_key}`)?.state, "cancelled");
  assert.deepEqual(errors, []);
  await loop.stop();
  conn.close();
});

test("a status can be recorded in its caller's transaction and wakes only after commit", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:", { now: clock.now });
  const { first } = fixture(conn, clock);
  const { loop, errors, taskSource } = setup(conn, clock, new FakeRuntime());
  const sentBodies: string[] = [];
  taskSource.postComment = async (_repo, _issue, body) => { sentBodies.push(body); };
  loop.start();
  await drain();
  assert.throws(() => db.transaction(conn, () => {
    loop.enqueueStatus(first, "discarded", { kind: "comment", body: "Discarded" });
    throw new Error("roll back");
  }), /roll back/);
  const id = db.transaction(conn, () => loop.enqueueStatus(first, "committed", { kind: "comment", body: "Committed" }))!;
  assert.deepEqual(sentBodies, []);
  await drain();
  assert.deepEqual(sentBodies, ["Committed"]);
  assert.equal(db.getOutbox(conn, id)?.state, "sent");
  assert.deepEqual(errors, []);
  await loop.stop();
  conn.close();
});

test("hung port calls time out, and shutdown aborts calls that ignore the signal", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const { loop, taskSource, notifier } = setup(conn, clock, runtime, { portTimeoutMs: 5 });
  let startSignal: AbortSignal | undefined;
  let healthSignal: AbortSignal | undefined;
  let lookupSignal: AbortSignal | undefined;
  let commentSignal: AbortSignal | undefined;
  let healthChecks = 0;
  let alertSends = 0;
  let taskReads = 0;
  let resolveStart!: (value: string) => void;
  runtime.start = (request, signal) => {
    startSignal = signal;
    return new Promise((resolve) => { resolveStart = (reference) => resolve({ launchKey: request.launchKey, reference }); });
  };
  runtime.list = (_key, signal) => {
    lookupSignal = signal;
    return new Promise(() => {});
  };
  runtime.health = (signal) => {
    healthChecks++;
    healthSignal = signal;
    return new Promise(() => {});
  };
  taskSource.readChanges = (_repo, _cursor, _targets, signal) => {
    taskReads++;
    assert.ok(signal);
    return new Promise(() => {});
  };
  notifier.send = async () => { alertSends++; return sent(undefined); };

  startBatch(loop, batchId);
  await drain();
  const run = db.getOpenRun(conn, first)!;
  enqueueTestAlert(conn, batchId, clock.now());
  loop.wake();
  clock.advance(5);
  await drain();
  assert.equal(startSignal?.aborted, true);
  assert.equal(db.getRun(conn, run.id)?.state, "unknown");
  assert.equal(taskReads, 1);
  assert.equal(healthChecks, 1);
  clock.advance(5);
  await drain();
  assert.equal(lookupSignal?.aborted, true);
  assert.equal(healthChecks, 2);
  assert.equal(alertSends, 1);

  taskSource.postComment = (_repo, _issue, _body, _key, signal) => {
    commentSignal = signal;
    return new Promise(() => {});
  };
  const comment = loop.enqueueStatus(first, "hung", { kind: "comment", body: "Waiting" })!;
  await drain();
  assert.equal(db.getOutbox(conn, comment)?.state, "sending");
  let stopped = false;
  const stop = loop.stop().then(() => { stopped = true; });
  await drain();
  assert.equal(stopped, true);
  await stop;
  assert.equal(healthSignal?.aborted, true);
  assert.equal(commentSignal?.aborted, true);
  assert.equal(db.getOutbox(conn, comment)?.state, "unknown");
  resolveStart("late");
  await drain();
  assert.equal(db.getRun(conn, run.id)?.external_ref, null);
  assert.equal(clock.timers.size, 0);
  conn.close();
});

test("an async error handler can reject while the safety check continues", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { worker } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  let calls = 0;
  const unavailable = new FakeRuntime();
  unavailable.health = async () => { throw new Error("host unavailable"); };
  const { loop } = setup(conn, clock, runtime, {
    runtime: (id) => id === worker ? unavailable : runtime,
    onError: async () => { calls++; throw new Error("error handler failed"); },
  });
  loop.start();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.deepEqual(db.listHosts(conn).filter((host) => host.id !== worker).map((host) => host.state), ["online"]);
  await loop.stop();
  conn.close();
});

test("a backward wall clock jump cannot stretch a scheduled wake beyond the safety interval", (t) => {
  t.mock.method(Date, "now", () => -10_000);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let wakes = 0;
  systemClock.at(1_100, () => { wakes++; }, 100);
  t.mock.timers.tick(99);
  assert.equal(wakes, 0);
  t.mock.timers.tick(1);
  assert.equal(wakes, 1);
});

test("a second connection cannot recover a live claim, and an expired owner cannot settle it", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "loop-lease-"));
  const file = join(directory, "state.db");
  const conn = db.openDatabase(file);
  const other = db.openDatabase(file);
  t.after(() => { other.close(); conn.close(); rmSync(directory, { recursive: true, force: true }); });
  const clock = new FakeClock();
  const later = new FakeClock();
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  let finish!: (delivery: Delivery<string>) => void;
  runtime.onStart = (_request, key) => {
    runtime.create(key);
    return new Promise((resolve) => { finish = resolve; });
  };
  const active = setup(conn, clock, runtime, { ownerLeaseMs: 60 });
  const standby = setup(other, later, runtime, { ownerLeaseMs: 60 });
  startBatch(active.loop, batchId);
  await drain();
  const run = db.getOpenRun(other, first)!;
  const key = `launch:${run.launch_key}`;
  assert.equal(db.getOutboxByKey(other, key)?.state, "sending");
  assert.throws(() => standby.loop.start(), /already has a running engine loop/);
  assert.equal(db.getOutboxByKey(other, key)?.state, "sending");

  clock.advance(20);
  await drain();
  later.advance(60);
  assert.throws(() => standby.loop.start(), /already has a running engine loop/);
  assert.equal(db.getOutboxByKey(other, key)?.state, "sending");

  later.advance(20);
  standby.loop.start();
  await drain();
  assert.equal(db.getOutboxByKey(other, key)?.state, "sent");
  assert.equal(running(other, first).external_ref, "agent-1");

  // The previous process resumes after takeover, with a late response from its abandoned request.
  finish(sent("stale"));
  await drain();
  assert.equal(running(other, first).external_ref, "agent-1");
  assert.equal(db.listCardHistory(other, first).some((event) => event.kind === "StartConfirmed"), false);
  assert.equal(active.errors.length, 1);
  await active.loop.stop();
  assert.throws(() => setup(conn, later, runtime).loop.start(), /already has a running engine loop/);
  await standby.loop.stop();
  active.loop.start();
  await drain();
  await active.loop.stop();
  assert.equal(runtime.calls.filter((call) => call.startsWith("start:")).length, 1);
});

test("start reconciliation applies a persisted report even if an observation already proved the run exists", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const { loop } = setup(conn, clock, runtime);
  runtime.onStart = (_request, key) => {
    const reply = runtime.create(key);
    const work = db.getRunByLaunchKey(conn, key)!;
    if (work.kind !== "work") return reply;
    loop.accept({ type: "RunObserved", run_id: work.id, observation_id: "early", status: "active" });
    return { state: "unclear" };
  };
  let returned!: () => void;
  runtime.onLookup = async (key) => {
    await new Promise<void>((resolve) => { returned = resolve; });
    const work = db.getRunByLaunchKey(conn, key)!;
    persistReport(conn, work, { pr_number: 2, head_sha: SHA1, summary: "Persisted during keyed lookup" });
    return runtime.observe(key, "idle");
  };
  startBatch(loop, batchId);
  await drain();
  returned();
  await drain();
  const [work] = db.listCardRuns(conn, first);
  assert.equal(work?.state, "succeeded");
  assert.equal(work.external_ref, "agent-1");
  assert.equal(db.getOpenLease(conn, work.id), undefined);
  assert.equal(db.getOutboxByKey(conn, `launch:${work.launch_key}`)?.state, "sent");
  assert.equal(db.getOpenRun(conn, first), undefined);
  assert.equal(db.getCard(conn, first)?.stage, "working");
  await loop.stop();
  conn.close();
});

test("the inbox applies reports from unknown runs even when runtime lookup is unavailable", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  runtime.onStart = (_request, key) => key.includes(":work:") ? { state: "unclear" } : runtime.create(key);
  runtime.onLookup = () => { throw new RuntimeError("unclear"); };
  const { loop } = setup(conn, clock, runtime);
  startBatch(loop, batchId);
  await drain();
  const work = db.getOpenRun(conn, first)!;
  assert.equal(work.state, "unknown");
  clock.advance(100);
  await drain();
  assert.equal(db.getRun(conn, work.id)?.state, "unknown");
  persistReport(conn, work, { pr_number: 2, head_sha: SHA1, summary: "Recovered from the inbox" });
  clock.advance(100);
  await drain();
  assert.equal(db.getRun(conn, work.id)?.state, "succeeded");
  assert.equal(db.getOpenLease(conn, work.id), undefined);
  assert.equal(db.getOpenRun(conn, first), undefined);
  assert.equal(db.getCard(conn, first)?.stage, "working");
  await loop.stop();
  conn.close();
});

test("start confirmation and the first observation preserve the agent handle in every order", async (t) => {
  for (const status of ["active", "idle"] as const) {
    for (const firstEvent of ["observation", "confirmation", "unclear start"] as const) {
      await t.test(`${status}: ${firstEvent} first`, async () => {
        const clock = new FakeClock();
        const conn = db.openDatabase(":memory:");
        const { batchId, first } = fixture(conn, clock);
        const runtime = new FakeRuntime();
        let confirm!: (delivery: Delivery<string>) => void;
        runtime.onStart = (_request, key) => {
          runtime.create(key);
          return new Promise((resolve) => { confirm = resolve; });
        };
        const { loop } = setup(conn, clock, runtime);
        startBatch(loop, batchId);
        await drain();
        const run = db.getOpenRun(conn, first)!;
        const observation = { type: "RunObserved", run_id: run.id, observation_id: "first", status } as const;
        const handle = runtime.agents.get(run.launch_key)!;
        if (firstEvent !== "confirmation") loop.accept(observation);
        confirm(firstEvent === "unclear start" ? { state: "unclear" } : sent(handle));
        await drain();
        if (firstEvent === "confirmation") loop.accept(observation);
        await drain();
        assert.equal(running(conn, first).external_ref, handle);
        assert.equal(db.getOutboxByKey(conn, `launch:${run.launch_key}`)?.state, "sent");
        assert.deepEqual(db.listRunObservations(conn, run.id), ["first"]);
        await loop.stop();
        conn.close();
      });
    }
  }
});

test("a delayed add cannot undo a newer remove for the same issue label", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { first } = fixture(conn, clock);
  const { loop, taskSource } = setup(conn, clock, new FakeRuntime());
  let present = false;
  const writes: boolean[] = [];
  taskSource.setLabel = async (_repo, _issue, _label, desired) => {
    writes.push(desired);
    if (writes.length === 1) throw new GitHubRequestError(429);
    present = desired;
  };
  taskSource.readChanges = async () => ({
    ...emptyTasks(),
    issues: [{ id: 1, number: 1, updatedAt: clock.now(), state: "open", title: "Task 1",
      url: "https://github.com/example/tasks/issues/1", labels: present ? ["working"] : [] }],
  });
  const add = loop.enqueueStatus(first, "add", { kind: "label", label: "working", present: true })!;
  loop.start();
  await drain();
  assert.equal(db.getOutbox(conn, add)?.state, "pending");
  const remove = loop.enqueueStatus(first, "remove", { kind: "label", label: "WORKING", present: false })!;
  await drain();
  assert.equal(db.getOutbox(conn, remove)?.state, "sent");
  clock.advance(10);
  await drain();
  assert.equal(present, false);
  assert.deepEqual(writes, [true, false]);
  assert.equal(db.getOutbox(conn, add)?.state, "cancelled");
  await loop.stop();
  conn.close();
});

test("an unresolved label delivery holds only newer intents for that same label", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { first } = fixture(conn, clock);
  const { loop, taskSource } = setup(conn, clock, new FakeRuntime());
  const writes: string[] = [];
  taskSource.setLabel = async (_repo, _issue, label, present) => {
    writes.push(`${label}:${present}`);
    if (writes.length === 1) throw new Error("unclear");
  };
  loop.enqueueStatus(first, "add", { kind: "label", label: "working", present: true });
  loop.start();
  await drain();
  loop.enqueueStatus(first, "remove", { kind: "label", label: "working", present: false });
  loop.enqueueStatus(first, "unrelated", { kind: "label", label: "reviewed", present: true });
  await drain();
  assert.deepEqual(writes, ["working:true", "reviewed:true"]);
  taskSource.readChanges = async () => ({
    ...emptyTasks(),
    issues: [{ id: 1, number: 1, updatedAt: clock.now(), state: "open", title: "Task 1",
      url: "https://github.com/example/tasks/issues/1", labels: ["working", "reviewed"] }],
  });
  clock.advance(100);
  await drain();
  assert.deepEqual(writes, ["working:true", "reviewed:true"]);
  await loop.stop();
  conn.close();
});

test("a poison row backs off without blocking later deliveries, even after a claim committed", async (t) => {
  for (const fault of ["before_claim", "settlement_written"] as const) {
    await t.test(fault, async () => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:");
      const { first } = fixture(conn, clock);
      const { loop, errors, taskSource } = setup(conn, clock, new FakeRuntime(), {
        checkpoint: (point, row) => {
          if (point === fault && row.dedupe_key.endsWith(":poison")) throw new Error("poison row");
        },
      });
      const seen = new Set<string>();
      taskSource.postComment = async (_repo, _issue, _body, key) => { seen.add(key); };
      taskSource.findComment = async (_repo, _issue, key) => seen.has(key) ? 42 : null;
      const poison = loop.enqueueStatus(first, "poison", { kind: "comment", body: "Poison" })!;
      const good = loop.enqueueStatus(first, "good", { kind: "comment", body: "Send this" })!;
      loop.start();
      await drain();
      assert.equal(db.getOutbox(conn, good)?.state, "sent");
      assert.equal(db.getOutbox(conn, poison)?.state, fault === "before_claim" ? "pending" : "unknown");
      assert.equal(db.getOutbox(conn, poison)?.next_attempt_at, clock.now() + 10);
      assert.equal(errors.length, 1);
      clock.advance(10);
      await drain();
      assert.equal(db.getOutbox(conn, poison)?.state, fault === "before_claim" ? "pending" : "sent");
      await loop.stop();
      conn.close();
    });
  }
});

test("a row rescheduled after selection cannot be taken before its new due time", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { first } = fixture(conn, clock);
  let delayed = false;
  const { loop, taskSource } = setup(conn, clock, new FakeRuntime(), {
    checkpoint: (point, row) => {
      if (point !== "before_claim" || delayed) return;
      delayed = true;
      db.moveOutbox(conn, row.id, "pending", "pending", { next_attempt_at: clock.now() + 10 });
    },
  });
  let sends = 0;
  taskSource.postComment = async () => { sends++; };
  const id = loop.enqueueStatus(first, "post", { kind: "comment", body: "Post this" })!;
  loop.start();
  await drain();
  assert.equal(sends, 0);
  assert.equal(db.getOutbox(conn, id)?.state, "pending");
  clock.advance(9);
  await drain();
  assert.equal(sends, 0);
  clock.advance(1);
  await drain();
  assert.equal(sends, 1);
  assert.equal(db.getOutbox(conn, id)?.state, "sent");
  await loop.stop();
  conn.close();
});

test("unclear non-start lookups end at a persisted cap and ask the owner about the delivery", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { first, batchId } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const { loop, taskSource, notifier } = setup(conn, clock, runtime, { maxLookupAttempts: 2 });
  let commentLookups = 0;
  let alertLookups = 0;
  let posts = 0;
  taskSource.postComment = async () => { posts++; throw new Error("unclear write"); };
  taskSource.findComment = async () => { commentLookups++; throw new Error("unclear lookup"); };
  notifier.send = async () => ({ state: "unclear" });
  notifier.lookup = async () => { alertLookups++; return { state: "unclear" }; };
  const comment = loop.enqueueStatus(first, "comment", { kind: "comment", body: "Status" })!;
  const alert = enqueueTestAlert(conn, batchId, clock.now());
  loop.start();
  await drain();
  assert.equal(db.getOutbox(conn, comment)?.state, "unknown");
  assert.equal(commentLookups, 1);
  assert.equal(alertLookups, 1);
  await loop.stop();
  loop.start();
  await drain();
  clock.advance(100);
  await drain();
  assert.equal(db.getOutbox(conn, comment)?.state, "failed");
  assert.equal(db.getOutbox(conn, comment)?.attempts, 1);
  assert.equal(db.getOutbox(conn, alert)?.state, "failed");
  assert.equal(alertLookups, 3, "the new owner entry gets its own alert");
  const entry = db.listOpenNeedsOwnerFor(conn, { card_id: first })[0]!;
  assert.equal(entry.kind, "delivery_unclear");
  assert.match(entry.reason, /comment/);
  assert.equal(db.getCard(conn, first)?.hold, "owner");
  clock.advance(100);
  await drain();
  clock.advance(100);
  await drain();
  assert.equal(commentLookups, 2);
  assert.equal(alertLookups, 4, "failed alerts do not generate alerts about alerts");
  assert.equal(posts, 1);
  assert.equal(loop.accept({ type: "OwnerDecision", need_id: entry.id, option: "acknowledge", user_id: null }).reason, "applied");
  assert.equal(db.getCard(conn, first)?.hold, "none");
  await loop.stop();
  conn.close();
});

test("confirming a missing start cancels its old outbox row and stops polling", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  let initial = true;
  runtime.onStart = (_request, key) => {
    if (!initial) return runtime.create(key);
    initial = false;
    return { state: "unclear" };
  };
  runtime.onLookup = () => { throw new RuntimeError("unclear"); };
  const { loop } = setup(conn, clock, runtime, { maxLookupAttempts: 1 });
  startBatch(loop, batchId);
  await drain();
  const run = db.getOpenRun(conn, first)!;
  clock.advance(100);
  await drain();
  const need = db.listOpenNeedsOwner(conn).find((entry) => entry.kind === "start_unclear")!;
  const key = `launch:${run.launch_key}`;
  assert.equal(db.getOutboxByKey(conn, key)?.state, "unknown", "starts keep reconciling while the run is open");
  const calls = () => runtime.calls.filter((call) => call === `lookup:${run.launch_key}`).length;
  assert.equal(calls(), 2);
  assert.equal(loop.accept({ type: "OwnerDecision", need_id: need.id, option: "confirm_missing", user_id: null }).reason, "applied");
  assert.equal(db.getOutboxByKey(conn, key)?.state, "cancelled");
  clock.advance(100);
  await drain();
  assert.equal(calls(), 2);
  assert.notEqual(db.getOpenRun(conn, first)?.id, run.id);
  await loop.stop();
  conn.close();
});

test("an unavailable T3 lookup raises a start entry without replacing a run accepted by the bridge", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const transport = new FakeT3CodeTransport();
  const find = transport.findRun.bind(transport);
  const lookups: string[] = [];
  let available = false;
  transport.findRun = async (key) => {
    lookups.push(key);
    if (!available) throw new T3CodeTransportError("unsupported");
    return find(key);
  };
  transport.failNextStart("lost-reply");
  const { loop } = setup(conn, clock, new FakeRuntime(), { runtime: new T3CodeRuntime(transport, () => undefined) });
  startBatch(loop, batchId);
  await drain();
  const run = db.getOpenRun(conn, first)!;
  assert.equal(run.state, "unknown");
  assert.equal(transport.starts, 1);
  clock.advance(100);
  await drain();
  assert.equal(db.listOpenNeedsOwner(conn)[0]?.kind, "start_unclear");
  assert.equal(db.getOpenLease(conn, run.id)?.run_id, run.id);
  assert.equal(transport.starts, 1);
  assert.deepEqual(lookups, [run.launch_key, run.launch_key]);

  available = true;
  clock.advance(100);
  await drain();
  assert.equal(running(conn, first).id, run.id);
  assert.equal(transport.starts, 1);
  assert.equal(db.listOpenNeedsOwner(conn).filter((need) => need.kind === "start_unclear").length, 0);
  await loop.stop();
  conn.close();
});

test("a stored report proves a cancelling lost start even while keyed lookup is unavailable", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const owner = db.insertUser(conn, "owner", clock.now());
  const runtime = new FakeRuntime();
  runtime.onStart = (_request, key) => {
    runtime.create(key);
    return { state: "unclear" };
  };
  runtime.onLookup = () => { throw new RuntimeError("permanent"); };
  const { loop } = setup(conn, clock, runtime, { maxOutboxAttempts: 2 });
  t.after(async () => { await loop.stop(); conn.close(); });
  startBatch(loop, batchId);
  await drain();
  const run = db.getOpenRun(conn, first)!;
  assert.equal(run.state, "unknown");
  assert.equal(run.external_ref, null);
  assert.equal(runtime.agents.size, 1);
  loop.accept({ type: "PullRequestObserved", card_id: first, state: "merged", number: 1, head_sha: SHA1 });
  clock.advance(100);
  await drain();
  const oldNeed = db.listOpenNeedsOwner(conn).find((need) => need.kind === "start_unclear")!;
  assert.ok(oldNeed);
  assert.equal(typeof db.getRun(conn, run.id)?.cancel_requested_at, "number");

  const result = { pr_number: 1, head_sha: SHA2, summary: "Reported before the worker stopped" };
  persistReport(conn, run, result);
  const snapshot = () => readNow(conn, readBoardRows(conn), { timezone: "UTC", dayStart: 0, runtimes: [] });
  const canStartAgain = () => snapshot().needs.some((need) => need.options.some((option) => option.id === "confirm_missing"));
  assert.equal(canStartAgain(), false, "the stored receipt hides the stale choice before the loop wakes");
  const stale = loop.accept({ type: "OwnerDecision", need_id: oldNeed.id, option: "confirm_missing", user_id: owner });
  assert.equal(stale.reason, "invalid_option");
  assert.ok(db.getOpenLease(conn, run.id));
  await drain();

  const cancel = `cancel:${run.launch_key}`;
  assert.equal(db.getRun(conn, run.id)?.state, "running");
  assert.ok(db.getOpenLease(conn, run.id));
  assert.equal(db.getRun(conn, run.id)?.report_applied_at, null);
  assert.equal(db.getOutboxByKey(conn, `launch:${run.launch_key}`)?.state, "sent");
  assert.equal(db.getOutboxByKey(conn, cancel)?.state, "pending");
  const need = db.listOpenNeedsOwner(conn).find((entry) => entry.kind === "cancel_unclear")!;
  assert.equal(need.run_id, run.id);
  assert.match(need.reason, /worker may still be running/i);
  assert.equal(canStartAgain(), false);
  clock.advance(10);
  await drain();
  assert.equal(db.getOutboxByKey(conn, cancel)?.state, "failed");
  assert.equal(db.getOutboxByKey(conn, cancel)?.attempts, 2);
  assert.equal(runtime.calls.filter((call) => call === cancel).length, 0, "no stop call uses a guessed handle");
  assert.ok(db.getOpenLease(conn, run.id));

  runtime.onLookup = undefined;
  assert.equal(loop.accept({ type: "OwnerDecision", need_id: need.id, option: "look_again", user_id: owner }).reason, "applied");
  await drain();
  assert.equal(runtime.calls.filter((call) => call === cancel).length, 1);
  assert.equal(db.getOutboxByKey(conn, cancel)?.state, "sent");
  assert.equal(db.getRun(conn, run.id)?.state, "cancelled");
  assert.equal(db.getRun(conn, run.id)?.report_applied_at, clock.now());
  assert.equal(db.getOpenLease(conn, run.id), undefined);
  assert.equal(db.getCard(conn, first)?.head_sha, SHA1);
  assert.equal(db.listCardHistory(conn, first).filter((event) => event.kind === "RunReportedLate").length, 1);
  assert.equal(runtime.agents.size, 1);
});

test("a cancel request uses report evidence already stored for an unknown start", async (t) => {
  const conn = db.openDatabase(":memory:");
  const clock = new FakeClock();
  const { first, batchId } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  runtime.onStart = () => ({ state: "unclear" });
  runtime.onLookup = () => { throw new RuntimeError("unclear"); };
  const { loop } = setup(conn, clock, runtime);
  t.after(async () => { await loop.stop(); conn.close(); });
  startBatch(loop, batchId);
  await drain();
  const run = db.getOpenRun(conn, first)!;
  assert.equal(run.state, "unknown");
  persistReport(conn, run, { pr_number: 1, head_sha: SHA1, summary: "Already reported" });
  loop.accept({ type: "PullRequestObserved", card_id: first, state: "merged", number: 1, head_sha: SHA1 });
  assert.equal(db.getRun(conn, run.id)?.state, "running");
  assert.equal(db.getRun(conn, run.id)?.report_applied_at, null);
  assert.ok(db.getOpenLease(conn, run.id));
  assert.equal(db.getOutboxByKey(conn, `cancel:${run.launch_key}`)?.state, "pending");
});

test("batch stop cancels a lost start even after its valid report exhausted application retries", async (t) => {
  for (const entryPoint of ["loop", "owner command"] as const) {
    await t.test(entryPoint, async (t) => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:");
      const { batchId, first } = fixture(conn, clock);
      const owner = db.insertUser(conn, "owner", clock.now());
      const runtime = new FakeRuntime();
      runtime.onStart = (_request, key) => {
        runtime.create(key);
        return { state: "unclear" };
      };
      runtime.onLookup = () => { throw new RuntimeError("unclear"); };
      const { loop } = setup(conn, clock, runtime, { maxOutboxAttempts: 2 });
      t.after(async () => { await loop.stop(); conn.close(); });
      startBatch(loop, batchId);
      await drain();
      const run = db.getOpenRun(conn, first)!;
      assert.equal(run.state, "unknown");
      clock.advance(100);
      await drain();
      assert.ok(db.listOpenNeedsOwner(conn).some((need) => need.kind === "start_unclear"));

      conn.exec(`CREATE TEMP TRIGGER fail_report_application BEFORE INSERT ON event
        WHEN NEW.kind = 'RunReported' AND NEW.actor = 'inbox'
        BEGIN SELECT RAISE(ABORT, 'persistent report fixture'); END;`);
      persistReport(conn, run, { pr_number: 1, head_sha: SHA1, summary: "Valid report from the worker" });
      loop.wake();
      await drain();
      for (let retry = 0; retry < 3; retry++) {
        clock.advance(10);
        await drain();
      }
      const exhausted = db.getRun(conn, run.id)!;
      assert.equal(exhausted.state, "unknown");
      assert.equal(exhausted.report_apply_failures, 4);
      assert.equal(exhausted.report_failed_at, clock.now());
      assert.equal(exhausted.report_applied_at, null);

      if (entryPoint === "loop") {
        assert.equal(loop.accept({ type: "BatchCommand", batch_id: batchId, command: "stop" }).reason, "applied");
      } else {
        db.transaction(conn, () => batchCommand(conn, batchId, { command: "stop" }, owner, clock.now(), loop.policyFor));
        loop.wake();
      }
      const key = `cancel:${run.launch_key}`;
      assert.equal(db.getOutboxByKey(conn, key)?.state, "pending");
      assert.equal(db.getRun(conn, run.id)?.state, "running");
      assert.ok(db.getOpenLease(conn, run.id));
      assert.equal(db.getBatch(conn, batchId)?.state, "stopped");
      assert.equal(db.getRun(conn, run.id)?.report_failed_at, exhausted.report_failed_at);
      const snapshot = readNow(conn, readBoardRows(conn), { timezone: "UTC", dayStart: 0, runtimes: [] });
      assert.equal(snapshot.needs.some((need) => need.options.some((option) => option.id === "confirm_missing")), false);

      await drain();
      clock.advance(10);
      await drain();
      assert.equal(db.getOutboxByKey(conn, key)?.state, "failed");
      assert.equal(db.getOutboxByKey(conn, key)?.attempts, 2);
      assert.ok(db.getOpenLease(conn, run.id));
      const needs = db.listOpenNeedsOwnerFor(conn, { card_id: first });
      assert.ok(needs.some((need) => need.kind === "cancel_unclear" && need.run_id === run.id));
      assert.equal(needs.some((need) => need.kind === "start_unclear"), false);
    });
  }
});

test("a lookup that finishes after the report settles delivery supplies the only handle cancellation can use", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  let finishLookup!: (runs: readonly RuntimeRun[]) => void;
  let lookups = 0;
  runtime.onStart = (_request, key) => {
    runtime.create(key, "worker-handle");
    return { state: "unclear" };
  };
  runtime.onLookup = () => {
    if (++lookups === 1) return new Promise((resolve) => { finishLookup = resolve; });
    throw new RuntimeError("unclear");
  };
  const stopped: string[] = [];
  const cancel = runtime.cancel;
  runtime.cancel = async (handle, signal) => {
    stopped.push(handle.reference);
    return cancel(handle, signal);
  };
  const { loop } = setup(conn, clock, runtime, { maxOutboxAttempts: 2 });
  t.after(async () => { await loop.stop(); conn.close(); });
  startBatch(loop, batchId);
  await drain();
  const run = db.getOpenRun(conn, first)!;
  const launch = `launch:${run.launch_key}`;
  const cancellation = `cancel:${run.launch_key}`;
  assert.equal(lookups, 1);
  assert.equal(db.getOutboxByKey(conn, launch)?.state, "unknown");

  loop.accept({ type: "PullRequestObserved", card_id: first, state: "merged", number: 1, head_sha: SHA1 });
  persistReport(conn, run, { pr_number: 1, head_sha: SHA1, summary: "Reported while the lookup was pending" });
  loop.wake();
  await drain();
  assert.equal(db.getOutboxByKey(conn, launch)?.state, "sent");
  assert.equal(db.getRun(conn, run.id)?.external_ref, null);
  assert.equal(db.getOutboxByKey(conn, cancellation)?.state, "pending");
  assert.equal(lookups, 2, "the first cancel lookup was unavailable");

  finishLookup(runtime.observe(run.launch_key));
  await drain();
  clock.advance(10);
  await drain();
  assert.deepEqual(stopped, ["worker-handle"]);
  assert.equal(lookups, 2, "the next cancel uses the saved handle");
  assert.equal(db.getRun(conn, run.id)?.external_ref, "worker-handle");
  assert.equal(db.getRun(conn, run.id)?.state, "cancelled");
  assert.equal(db.getOutboxByKey(conn, cancellation)?.state, "sent");
  assert.equal(db.getOpenLease(conn, run.id), undefined);
});

test("a reminder with a lost reply is reconciled by its original dedupe key", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const send = runtime.send;
  runtime.send = async (...args) => {
    await send(...args);
    throw new RuntimeError("unclear");
  };
  const { loop } = setup(conn, clock, runtime);
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  loop.accept({ type: "RunObserved", run_id: run.id, observation_id: "idle", status: "idle" });
  await drain();
  const marker = `nudge:${run.launch_key}:1`;
  assert.deepEqual(runtime.calls.slice(-2), [`report:${marker}`, `delivered:${run.launch_key}:${marker}`]);
  assert.equal(db.getOutboxByKey(conn, marker)?.state, "sent");
  await loop.stop();
  conn.close();
});

test("a permanent reminder refusal offers cancellation choices and keeps the worker slot", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  runtime.send = async () => { throw new RuntimeError("permanent", { reason: "resume-unavailable" }); };
  const { loop } = setup(conn, clock, runtime);
  t.after(async () => { await loop.stop(); conn.close(); });
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  loop.accept({ type: "RunObserved", run_id: run.id, observation_id: "idle", status: "idle" });
  await drain();
  assert.equal(db.getOutboxByKey(conn, `nudge:${run.launch_key}:1`)?.state, "failed");
  const [need] = db.listOpenNeedsOwner(conn);
  assert.equal(need?.kind, "run_overdue");
  assert.equal(need.run_id, run.id);
  assert.match(need.reason, /runtime refused the reminder/i);
  assert.deepEqual(JSON.parse(need.options!), ["cancel_retry", "cancel_hold"]);
  assert.ok(db.getOpenLease(conn, run.id));
});

test("startup repairs a failed reminder and an old Wait longer choice from a pre-upgrade database", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "reminder-upgrade-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "state.db");
  const clock = new FakeClock();
  const old = db.openDatabase(file, { migrations: db.MIGRATIONS.slice(0, 14) });
  const { first, worker } = fixture(old, clock);
  const run = db.reserveRun(old, { card_id: first, kind: "work", host_id: worker, deadline_at: clock.now() + 100 }, clock.now());
  db.transitionRun(old, run.id, "starting", clock.now(), "test");
  db.transitionRun(old, run.id, "running", clock.now(), "test", { external_ref: "old-run" });
  const { launch_key } = run;
  const key = `nudge:${launch_key}:1`;
  const failed = db.enqueueOutbox(old, { kind: "send", dedupe_key: key, card_id: first, run_id: run.id,
    payload: { launch_key, external_ref: "old-run", message: "report" } }, clock.now())!;
  db.moveOutbox(old, failed, "pending", "failed", { last_error: "permanent" });
  const cause = db.recordEvent(old, { kind: "need.opened", at: clock.now(), card_id: first, actor: "engine" });
  const previous = db.openNeedsOwner(old, { card_id: first, run_id: run.id, kind: "run_overdue", reason: "Over time",
    options: ["wait_longer", "cancel_retry", "cancel_hold"], recommended_action: "wait_longer", cause_event_id: cause }, clock.now());
  old.close();

  const conn = db.openDatabase(file);
  const { loop } = setup(conn, clock, new FakeRuntime());
  t.after(async () => { await loop.stop(); conn.close(); });
  loop.start();
  await drain();
  const entry = db.listOpenNeedsOwner(conn).find((need) => need.kind === "run_overdue")!;
  assert.notEqual(entry.id, previous);
  assert.deepEqual(JSON.parse(entry.options!), ["cancel_retry", "cancel_hold"]);
  await loop.stop();
  loop.start();
  await drain();
  assert.equal(db.listOpenNeedsOwner(conn).find((need) => need.kind === "run_overdue")?.id, entry.id);
  assert.equal(db.listCardHistory(conn, first).filter((event) => event.kind === "ReminderRefused").length, 1);
  assert.equal(db.getOutbox(conn, failed)?.state, "failed");
});

test("a host-wide runtime warning opens one visible entry and healthy recovery closes it", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first, worker } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  let available = true;
  runtime.health = async () => available ? { available } : { available, warning: "missing_threads" };
  const { loop } = setup(conn, clock, runtime, { safetyIntervalMs: 10 });
  t.after(async () => { await loop.stop(); conn.close(); });
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  available = false;
  clock.advance(10);
  await drain();
  const entry = db.listOpenNeedsOwner(conn).find((need) => need.kind === "host_unhealthy")!;
  assert.equal(entry.run_id, run.id);
  assert.equal(db.getHost(conn, worker)?.state, "offline");
  const now = readNow(conn, readBoardRows(conn), { timezone: "UTC", dayStart: 0, runtimes: [] });
  assert.equal(now.needs.find((need) => need.id === entry.id)?.kind, "host_unhealthy");
  clock.advance(10);
  await drain();
  assert.deepEqual(db.listOpenNeedsOwner(conn).filter((need) => need.kind === "host_unhealthy").map(({ id }) => id), [entry.id]);
  assert.ok(db.getOpenLease(conn, run.id));
  available = true;
  clock.advance(10);
  await drain();
  assert.equal(db.getNeedsOwner(conn, entry.id)?.resolution, "host_recovered");
  assert.equal(db.getHost(conn, worker)?.state, "online");
});

test("a refusal arriving after the deadline replaces the overdue choices", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  let rejectSend!: (error: RuntimeError) => void;
  runtime.send = () => new Promise((_resolve, reject) => { rejectSend = reject; });
  const { loop } = setup(conn, clock, runtime);
  t.after(async () => { await loop.stop(); conn.close(); });
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  loop.accept({ type: "RunObserved", run_id: run.id, observation_id: "idle", status: "idle" });
  await drain();
  clock.advance(50);
  await drain();
  const earlier = db.listOpenNeedsOwner(conn).find((need) => need.kind === "run_overdue")!;
  assert.ok(JSON.parse(earlier.options!).includes("wait_longer"));
  rejectSend(new RuntimeError("permanent"));
  await drain();
  const [replacement] = db.listOpenNeedsOwner(conn).filter((need) => need.kind === "run_overdue");
  assert.notEqual(replacement?.id, earlier.id);
  assert.match(replacement?.reason ?? "", /runtime refused the reminder/i);
  assert.deepEqual(JSON.parse(replacement!.options!), ["cancel_retry", "cancel_hold"]);
  assert.equal(db.getNeedsOwner(conn, earlier.id)?.resolution, "reminder_refused");
  assert.ok(db.listCardHistory(conn, first).some((event) => event.kind === "ReminderRefused"));
});

test("temporary or unconfirmed reminder delivery ends in the same owner entry after the retry budget", async (t) => {
  for (const failure of ["refused", "unclear"] as const) await t.test(failure, async (t) => {
    const clock = new FakeClock();
    const conn = db.openDatabase(":memory:");
    const { batchId, first } = fixture(conn, clock);
    const runtime = new FakeRuntime();
    let deliveries = 0;
    runtime.send = async () => { deliveries++; throw new RuntimeError(failure); };
    runtime.wasSent = async () => { throw new RuntimeError("unclear"); };
    const { loop } = setup(conn, clock, runtime, { maxOutboxAttempts: 2, maxLookupAttempts: 2, safetyIntervalMs: 15 });
    t.after(async () => { await loop.stop(); conn.close(); });
    startBatch(loop, batchId);
    await drain();
    const run = running(conn, first);
    loop.accept({ type: "RunObserved", run_id: run.id, observation_id: "idle", status: "idle" });
    await drain();
    assert.equal(db.listOpenNeedsOwner(conn).length, 0);
    clock.advance(15);
    await drain();
    clock.advance(15);
    await drain();
    assert.equal(db.getOutboxByKey(conn, `nudge:${run.launch_key}:1`)?.state, "failed");
    assert.equal(deliveries, failure === "refused" ? 2 : 1);
    const [need] = db.listOpenNeedsOwner(conn);
    assert.equal(need?.kind, "run_overdue");
    assert.match(need.reason, failure === "refused" ? /repeated attempts/i : /could not confirm delivery/i);
    assert.deepEqual(JSON.parse(need.options!), ["cancel_retry", "cancel_hold"]);
    assert.ok(db.getOpenLease(conn, run.id));
  });
});

test("a runtime's unconfirmed gone observation cannot release a worker slot", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  let goneConfirmed = false;
  runtime.status = async () => ({ status: "gone", id: `gone:${goneConfirmed}`, goneConfirmed });
  const { loop } = setup(conn, clock, runtime, { safetyIntervalMs: 10 });
  t.after(async () => { await loop.stop(); conn.close(); });
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  clock.advance(10);
  await drain();
  assert.equal(db.getRun(conn, run.id)?.state, "running");
  assert.ok(db.getOpenLease(conn, run.id));
  assert.deepEqual(db.listRunObservations(conn, run.id), []);
  goneConfirmed = true;
  clock.advance(10);
  await drain();
  assert.equal(db.getRun(conn, run.id)?.error_class, "gone");
  assert.equal(db.getOpenLease(conn, run.id), undefined);
});

test("pull request verification commits before a slow issue lane can exhaust its own budget", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { first } = fixture(conn, clock);
  db.setCardStage(conn, first, { stage: "fix", waiting_on: "merge", at: clock.now(), actor: "test" });
  db.setCardPullRequest(conn, first, { pr_number: 1, head_sha: SHA1 });
  const calls: string[] = [];
  let issueSignal: AbortSignal | undefined;
  const taskSource: TaskSource = {
    separatePolls: true,
    async readChanges(_repo, cursor, _targets, signal, _remaining, poll) {
      calls.push(poll?.lane ?? "shared");
      if (poll?.lane !== "pulls") {
        issueSignal = signal;
        return new Promise(() => {});
      }
      return { ...emptyTasks(), cursor: cursor ?? emptyTasks().cursor,
        pullRequests: [{ number: 1, state: "open", headSha: SHA2 }] };
    },
    findComment: async () => null, postComment: async () => {}, setLabel: async () => {}, setState: async () => {},
  };
  const { loop } = setup(conn, clock, new FakeRuntime(), { taskSource, portTimeoutMs: 20 });
  t.after(async () => { await loop.stop(); conn.close(); });
  loop.start();
  await drain();
  assert.deepEqual(calls, ["pulls", "issues"]);
  assert.equal(db.getCard(conn, first)?.head_sha, SHA2);
  assert.equal(issueSignal?.aborted, false);
  clock.advance(20);
  await drain();
  assert.equal(issueSignal?.aborted, true);
  assert.equal(db.getCard(conn, first)?.head_sha, SHA2);
});

test("Settings displays the automatic health state with its own observation time", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { worker } = fixture(conn, clock);
  db.setHostRuntimeHealth(conn, worker, "offline", clock.now());
  clock.advance(10);
  const { loop } = setup(conn, clock, new FakeRuntime());
  t.after(async () => { await loop.stop(); conn.close(); });
  loop.start();
  await drain();
  const settings = readSettings(conn, readBoardRows(conn), "UTC", DEFAULT_CHOICES);
  const server = settings.servers.find(({ id }) => id === worker);
  assert.equal(server?.state, "ok");
  assert.equal(server.checkedAt, clock.now());
});

test("the inbox records a late engine outcome without applying the report to a closed run", async (t) => {
  for (const receivedOpen of [true, false]) {
    await t.test(receivedOpen ? "closed after intake" : "closed before intake", async () => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:");
      const { batchId, first } = fixture(conn, clock);
      const runtime = new FakeRuntime();
      const { loop } = setup(conn, clock, runtime);
      startBatch(loop, batchId);
      await drain();
      const run = running(conn, first);
      loop.accept({ type: "BatchCommand", batch_id: batchId, command: "pause" });
      const payload = { pr_number: 8, head_sha: SHA1, summary: "Too late to count" };
      if (receivedOpen) persistReport(conn, run, payload);
      loop.accept({ type: "RunObserved", run_id: run.id, observation_id: "gone", status: "gone" });
      const closed = db.getRun(conn, run.id)!;
      assert.equal(closed.state, "failed");
      if (!receivedOpen) persistReport(conn, closed, payload);
      await drain();

      const consumed = db.getRun(conn, run.id)!;
      assert.equal(consumed.report_applied_at, clock.now());
      assert.equal(consumed.state, "failed");
      assert.equal(consumed.error_class, "gone");
      assert.equal(consumed.head_sha, null);
      assert.equal(db.getCard(conn, first)?.pr_number, null);
      assert.equal(db.listCardRuns(conn, first).length, 1);
      const events = db.listCardHistory(conn, first);
      assert.equal(events.filter((event) => event.kind === "RunReportedLate").length, 1);
      assert.match(events.find((event) => event.kind === "RunReported" && event.actor === "inbox")!.data!, /"outcome":"late"/);
      if (!receivedOpen) {
        assert.equal(consumed.result, closed.result);
        assert.deepEqual(JSON.parse(consumed.late_report_result!), payload);
      }
      await loop.stop();
      conn.close();
    });
  }
});

test("the engine lease recovery leaves the Settings worker's outbox rows alone", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { loop } = setup(conn, clock, new FakeRuntime());
  const records = ["settings:pending", "settings:sending"];
  const [pending, sending] = records.map((marker) => db.enqueueOutbox(conn, {
    kind: "settings_test", dedupe_key: marker, payload: {},
  }, clock.now())!);
  db.moveOutbox(conn, sending!, "pending", "sending");
  loop.start();
  await drain();
  assert.equal(db.getOutbox(conn, pending!)?.state, "pending");
  assert.equal(db.getOutbox(conn, sending!)?.state, "sending");
  await loop.stop();
  conn.close();
});

test("a paused loop renews its own expired lease and resumes deliveries", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { first } = fixture(conn, clock);
  const { loop, errors } = setup(conn, clock, new FakeRuntime(), { ownerLeaseMs: 30 });
  loop.start();
  await drain();
  clock.advance(31);
  await drain();
  const id = loop.enqueueStatus(first, "after-pause", { kind: "comment", body: "Ready" })!;
  await drain();
  assert.equal(db.getOutbox(conn, id)?.state, "sent");
  assert.deepEqual(errors, []);
  await loop.stop();
  conn.close();
});

test("heartbeat keeps the lease owned through repeated renewals while the loop is idle", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { loop } = setup(conn, clock, new FakeRuntime(), { ownerLeaseMs: 30 });
  const later = new FakeClock();
  const contender = setup(conn, later, new FakeRuntime(), { ownerLeaseMs: 30 });
  loop.start();
  await drain();
  for (let i = 0; i < 5; i++) {
    clock.advance(10);
    await drain();
    later.time = clock.now() + 21;
    assert.throws(() => contender.loop.start(), /already has a running engine loop/);
  }
  await loop.stop();
  contender.loop.start();
  await contender.loop.stop();
  conn.close();
});

test("safety observations advance a failed running agent and release its slot", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const { loop } = setup(conn, clock, runtime);
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  runtime.status = async () => ({ id: "worker-failed", status: "errored" });
  clock.advance(100);
  await drain();
  assert.equal(db.getRun(conn, run.id)?.state, "failed");
  assert.deepEqual(db.listRunObservations(conn, run.id), ["worker-failed"]);
  assert.equal(db.getOpenLease(conn, run.id), undefined);
  await loop.stop();
  conn.close();
});

test("a due deadline is processed before a report found in the same pass", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first, card, worker } = fixture(conn, clock, 2);
  const second = card(2);
  db.addSlot(conn, worker, "worker", clock.now(), null);
  db.addCardToBatch(conn, { batch_id: batchId, card_id: second, position: 1 }, clock.now());
  const { loop } = setup(conn, clock, new FakeRuntime());
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  persistReport(conn, run, { pr_number: 2, head_sha: SHA1, summary: "Arrived on the deadline" });
  clock.advance(50);
  await drain();
  const events = db.listCardHistory(conn, first);
  const deadline = events.find((e) => e.kind === "DeadlinePassed" && e.run_id === run.id)!;
  const reported = events.find((e) => e.kind === "RunReported" && e.actor === "inbox")!;
  const otherDeadline = db.listCardHistory(conn, second).find((e) => e.kind === "DeadlinePassed")!;
  assert.ok(deadline.id < reported.id);
  assert.ok(otherDeadline.id < reported.id);
  assert.equal(db.getRun(conn, run.id)?.state, "succeeded");
  await loop.stop();
  conn.close();
});

test("closing a dependency immediately notifies a waiting dependent card", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { first, card } = fixture(conn, clock);
  const dependency = card(2);
  db.addDependency(conn, first, dependency, clock.now());
  const { loop } = setup(conn, clock, new FakeRuntime());
  loop.accept({ type: "TaskChanged", card_id: dependency, closed: true });
  const entry = db.listOpenNeedsOwnerFor(conn, { card_id: first })[0];
  assert.equal(entry?.kind, "blocked");
  assert.deepEqual(JSON.parse(entry.dependency_ids!), [dependency]);
  conn.close();
});

test("a missing comment snapshot does not replay a write that can still land", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { first } = fixture(conn, clock);
  const { loop, taskSource } = setup(conn, clock, new FakeRuntime());
  let posted = 0;
  let visible = false;
  taskSource.postComment = async () => { posted++; throw new Error("reply lost while the write was pending"); };
  taskSource.findComment = async () => visible ? 42 : null;
  const id = loop.enqueueStatus(first, "slow-comment", { kind: "comment", body: "Ready" })!;
  loop.start();
  await drain();
  assert.equal(db.getOutbox(conn, id)?.state, "unknown");
  clock.advance(10);
  await drain();
  assert.equal(posted, 1);
  visible = true;
  clock.advance(90);
  await drain();
  assert.equal(db.getOutbox(conn, id)?.state, "sent");
  assert.equal(posted, 1);
  await loop.stop();
  conn.close();
});

test("an uncertain label keeps conflicting changes behind it even after escalation", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { first } = fixture(conn, clock);
  const { loop, taskSource } = setup(conn, clock, new FakeRuntime(), { maxLookupAttempts: 2 });
  const writes: boolean[] = [];
  taskSource.setLabel = async (_repo, _issue, _label, present) => {
    writes.push(present);
    if (present) throw new Error("older add may still land");
  };
  taskSource.readChanges = async () => ({ ...emptyTasks(), issues: [{
    id: 1, number: 1, updatedAt: clock.now(), state: "open", title: "Task 1",
    url: "https://github.com/example/tasks/issues/1", labels: [],
  }] });
  const add = loop.enqueueStatus(first, "uncertain-add", { kind: "label", label: "working", present: true })!;
  loop.start();
  await drain();
  const remove = loop.enqueueStatus(first, "new-remove", { kind: "label", label: "working", present: false })!;
  clock.advance(10);
  await drain();
  assert.equal(db.getOutbox(conn, remove)?.state, "pending");
  clock.advance(90);
  await drain();
  assert.equal(db.getOutbox(conn, add)?.state, "failed");
  assert.equal(db.getOutbox(conn, remove)?.state, "pending");
  assert.deepEqual(writes, [true]);
  assert.equal(db.listOpenNeedsOwnerFor(conn, { card_id: first })[0]?.kind, "label_delivery_unclear");
  await loop.stop();
  conn.close();
});

test("a running target allows idempotent cancel retries up to the configured attempt limit", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  let attempts = 0;
  runtime.onCancel = async () => ++attempts <= 4 ? { state: "unclear" } : sent(undefined);
  const { loop } = setup(conn, clock, runtime, { maxOutboxAttempts: 5 });
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  loop.accept({ type: "PullRequestObserved", card_id: first, state: "merged", number: 1, head_sha: SHA1 });
  await drain();
  for (const backoff of [10, 20, 40, 80]) {
    clock.advance(backoff);
    await drain();
  }
  assert.equal(attempts, 5);
  assert.equal(db.getRun(conn, run.id)?.state, "cancelled");
  assert.equal(db.getOutboxByKey(conn, `cancel:${run.launch_key}`)?.state, "sent");
  await loop.stop();
  conn.close();
});

test("a cancel is delivered while an unrelated port call is still hung", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const { loop, taskSource } = setup(conn, clock, runtime);
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  taskSource.postComment = () => new Promise(() => {});
  const comment = loop.enqueueStatus(first, "hung", { kind: "comment", body: "Still pending" })!;
  await drain();
  assert.equal(db.getOutbox(conn, comment)?.state, "sending");
  loop.accept({ type: "PullRequestObserved", card_id: first, state: "merged", number: 1, head_sha: SHA1 });
  await drain();
  assert.equal(db.getRun(conn, run.id)?.state, "cancelled");
  assert.equal(db.getOutbox(conn, comment)?.state, "sending");
  await loop.stop();
  conn.close();
});

test("obsolete reminders and cancels are skipped at claim time", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  const { loop } = setup(conn, clock, runtime);
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  loop.accept({ type: "RunObserved", run_id: run.id, observation_id: "idle", status: "idle" });
  loop.accept({ type: "PullRequestObserved", card_id: first, state: "merged", number: 1, head_sha: SHA1 });
  loop.accept({ type: "CancelConfirmed", run_id: run.id });
  await drain();
  assert.equal(db.getOutboxByKey(conn, `nudge:${run.launch_key}:1`)?.state, "cancelled");
  assert.equal(db.getOutboxByKey(conn, `cancel:${run.launch_key}`)?.state, "cancelled");
  assert.equal(runtime.calls.some((call) => /^(report|cancel):/.test(call)), false);
  await loop.stop();
  conn.close();
});

test("a malformed inbox report escalates once while other reports and deliveries progress", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first, card, worker } = fixture(conn, clock, 2);
  const second = card(2);
  db.addSlot(conn, worker, "worker", clock.now(), null);
  db.addCardToBatch(conn, { batch_id: batchId, card_id: second, position: 1 }, clock.now());
  const { loop } = setup(conn, clock, new FakeRuntime());
  startBatch(loop, batchId);
  await drain();
  const bad = running(conn, first);
  const good = running(conn, second);
  persistReport(conn, bad, { pr_number: 0, head_sha: SHA1, summary: "Invalid" });
  persistReport(conn, good, { pr_number: 2, head_sha: SHA1, summary: "Ready" });
  const comment = loop.enqueueStatus(second, "ready", { kind: "comment", body: "Ready for review" })!;
  await drain();
  assert.equal(db.getRun(conn, good.id)?.state, "succeeded");
  assert.equal(db.getOutbox(conn, comment)?.state, "sent");
  assert.equal(db.getRun(conn, bad.id)?.state, "running");
  assert.equal(db.getRun(conn, bad.id)?.report_applied_at, clock.now());
  assert.equal(db.listOpenNeedsOwnerFor(conn, { card_id: first })[0]?.kind, "processing_failed");
  loop.wake();
  await drain();
  assert.equal(db.listCardHistory(conn, first).filter((event) => event.kind === "ProcessingFailed").length, 1);
  await loop.stop();
  conn.close();
});

test("a failing deadline rolls back only that fact and leaves the sender and other runs live", async () => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first, card, worker } = fixture(conn, clock, 2);
  const second = card(2);
  db.addSlot(conn, worker, "worker", clock.now(), null);
  db.addCardToBatch(conn, { batch_id: batchId, card_id: second, position: 1 }, clock.now());
  const { loop } = setup(conn, clock, new FakeRuntime());
  startBatch(loop, batchId);
  await drain();
  const failed = running(conn, first);
  conn.exec(`CREATE TEMP TRIGGER fail_deadline BEFORE INSERT ON event
    WHEN NEW.kind = 'DeadlinePassed' AND NEW.run_id = ${failed.id}
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;`);
  clock.advance(50);
  const comment = loop.enqueueStatus(second, "working", { kind: "comment", body: "Still working" })!;
  await drain();
  assert.equal(db.getRun(conn, failed.id)?.deadline_at, failed.deadline_at);
  assert.equal(db.listOpenNeedsOwnerFor(conn, { card_id: first })[0]?.kind, "processing_failed");
  assert.equal(db.listOpenNeedsOwnerFor(conn, { card_id: second })[0]?.kind, "run_overdue");
  assert.equal(db.getOutbox(conn, comment)?.state, "sent");
  await loop.stop();
  conn.close();
});

test("a valid report stays pending after a transient write failure and retries atomically", async (t) => {
  const triggers = [
    ["engine audit", "BEFORE INSERT ON event", "NEW.kind = 'RunReported' AND NEW.actor = 'inbox'"],
    ["applied marker", "BEFORE UPDATE OF report_applied_at ON run", "NEW.report_applied_at IS NOT NULL"],
  ] as const;
  for (const [name, trigger, when] of triggers) {
    await t.test(name, async () => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:");
      const { first, batchId } = fixture(conn, clock);
      const { loop, errors } = setup(conn, clock, new FakeRuntime());
      startBatch(loop, batchId);
      await drain();
      const run = running(conn, first);
      let fail = true;
      conn.function("fail_once", () => {
        if (!fail) return 0;
        fail = false;
        return 1;
      });
      conn.exec(`CREATE TEMP TRIGGER report_write_fault ${trigger} WHEN ${when} AND fail_once()
        BEGIN SELECT RAISE(ABORT, 'transient report fixture'); END;`);
      persistReport(conn, run, { pr_number: 4, head_sha: SHA1, summary: "A valid report" });
      loop.wake();
      await drain();
      assert.equal(db.getRun(conn, run.id)?.state, "running");
      assert.equal(db.getRun(conn, run.id)?.report_applied_at, null);
      assert.equal(db.listCardHistory(conn, first).some((event) => event.actor === "inbox"), false);
      assert.equal(db.listOpenNeedsOwnerFor(conn, { card_id: first }).some((need) => need.kind === "processing_failed"), false);
      assert.equal(errors.length, 1);
      clock.advance(10);
      await drain();
      assert.equal(db.getRun(conn, run.id)?.state, "succeeded");
      assert.equal(db.getRun(conn, run.id)?.report_applied_at, clock.now());
      assert.equal(db.listCardHistory(conn, first).filter((event) => event.kind === "RunReported" && event.actor === "inbox").length, 1);
      await loop.stop();
      conn.close();
    });
  }
});

test("a valid stored report applies without rewriting its original JSON field order", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const { loop, errors } = setup(conn, clock, new FakeRuntime());
  t.after(async () => { await loop.stop(); conn.close(); });
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  const payload = { summary: "A valid report", head_sha: SHA1, pr_number: 4 };
  persistReport(conn, run, payload);
  assert.equal(db.getRun(conn, run.id)?.result, JSON.stringify(payload));

  loop.wake();
  await drain();
  const applied = db.getRun(conn, run.id)!;
  assert.equal(applied.state, "succeeded");
  assert.equal(applied.result, JSON.stringify(payload));
  assert.equal(applied.report_applied_at, clock.now());
  assert.equal(db.getCard(conn, first)?.pr_number, null);
  assert.equal(db.getCard(conn, first)?.publication_run_id, run.id);
  assert.deepEqual(errors, []);
});

test("persistent report application failure reaches its cap when restarting after each attempt", async (t) => {
  const clock = new FakeClock();
  const directory = mkdtempSync(join(tmpdir(), "report-restarts-"));
  const file = join(directory, "app.db");
  let conn = db.openDatabase(file);
  const { batchId, first } = fixture(conn, clock);
  const runtime = new FakeRuntime();
  let current = setup(conn, clock, runtime);
  t.after(async () => { await current.loop.stop(); conn.close(); rmSync(directory, { recursive: true, force: true }); });
  startBatch(current.loop, batchId);
  await drain();
  const run = running(conn, first);
  const payload = { summary: "A valid report", head_sha: SHA1, pr_number: 4 };
  conn.exec(`CREATE TRIGGER persistent_report_fault BEFORE INSERT ON event
    WHEN NEW.kind = 'RunReported' AND NEW.actor = 'inbox' AND NEW.run_id = ${run.id}
    BEGIN SELECT RAISE(ABORT, 'persistent report fixture'); END;`);
  persistReport(conn, run, payload);
  const reviews = () => db.listNeedsOwnerFor(conn, { card_id: first }).filter((need) => need.kind === "report_application_failed");
  const restart = async () => {
    await current.loop.stop();
    conn.close();
    clock.advance(10);
    conn = db.openDatabase(file);
    current = setup(conn, clock, runtime);
    current.loop.start();
    await drain();
  };
  current.loop.wake();
  await drain();
  for (let attempt = 1; attempt <= 4; attempt++) {
    assert.equal(current.errors.length, 1);
    assert.equal(reviews().length, attempt === 4 ? 1 : 0);
    assert.equal(db.getRun(conn, run.id)?.report_apply_failures, attempt);
    if (attempt < 4) await restart();
  }
  assert.equal(db.getRun(conn, run.id)?.report_applied_at, null);
  assert.equal(db.getRun(conn, run.id)?.result, JSON.stringify(payload));
  assert.equal(db.getRun(conn, run.id)?.state, "running");
  assert.equal(reviews().length, 1);
  assert.equal(reviews()[0]?.run_id, run.id);
  assert.equal(current.loop.accept({ type: "OwnerDecision", need_id: reviews()[0]!.id, option: "acknowledge", user_id: null }).reason, "applied");
  await restart();
  assert.deepEqual(current.errors, []);
  assert.equal(reviews().length, 1);
});

test("two failed reports on one card each exhaust their own budget and open their own entry", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { first } = fixture(conn, clock);
  const { loop, errors } = setup(conn, clock, new FakeRuntime());
  t.after(async () => { await loop.stop(); conn.close(); });
  const runs = [1, 2].map((pr_number) => {
    const at = clock.now();
    const run = db.reserveRun(conn, { card_id: first, kind: "work", deadline_at: at + 50 }, at);
    const closed = db.transitionRun(conn, run.id, "cancelled", at, "fixture");
    persistReport(conn, closed, { pr_number, head_sha: SHA1, summary: "Valid report" });
    return run.id;
  });
  conn.exec(`CREATE TEMP TRIGGER fail_two_reports BEFORE INSERT ON event
    WHEN NEW.kind = 'RunReported' AND NEW.actor = 'inbox'
    BEGIN SELECT RAISE(ABORT, 'persistent report fixture'); END;`);
  loop.start();
  await drain();
  for (let attempt = 2; attempt <= 4; attempt++) {
    clock.advance(10);
    await drain();
    assert.equal(errors.length, attempt * runs.length);
  }
  const reviews = () => db.listOpenNeedsOwnerFor(conn, { card_id: first })
    .filter((need) => need.kind === "report_application_failed").map((need) => need.run_id).sort();
  assert.deepEqual(reviews(), runs);
  assert.ok(runs.every((id) => db.getRun(conn, id)?.report_failed_at === clock.now()));
  clock.advance(1_000);
  await drain();
  assert.deepEqual(reviews(), runs);
  assert.equal(errors.length, 8);
});

test("an unclear cancel of an idle run retries and asks the owner at the attempt cap", async (t) => {
  for (const confirms of [true, false]) {
    await t.test(confirms ? "cancel confirms on retry" : "cancel exhausts its cap", async () => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:");
      const { batchId, first } = fixture(conn, clock);
      const runtime = new FakeRuntime();
      let attempts = 0;
      runtime.onCancel = async () => (++attempts === 2 && confirms) ? sent(undefined) : { state: "unclear" };
      runtime.status = async () => ({ status: "idle", id: "idle-cancel-target" });
      const { loop } = setup(conn, clock, runtime, { maxOutboxAttempts: 2 });
      startBatch(loop, batchId);
      await drain();
      const run = running(conn, first);
      const marker = `cancel:${run.launch_key}`;
      loop.accept({ type: "PullRequestObserved", card_id: first, state: "merged", number: 1, head_sha: SHA1 });
      await drain();
      assert.equal(attempts, 1);
      assert.equal(db.getOutboxByKey(conn, marker)?.state, "pending");
      clock.advance(10);
      await drain();
      assert.equal(attempts, 2);
      assert.equal(db.getOutboxByKey(conn, marker)?.state, confirms ? "sent" : "failed");
      assert.equal(db.getRun(conn, run.id)?.state, confirms ? "cancelled" : "running");
      assert.equal(db.getOpenLease(conn, run.id) === undefined, confirms);
      assert.equal(db.listOpenNeedsOwnerFor(conn, { card_id: first }).filter((need) => need.kind === "cancel_unclear").length,
        confirms ? 0 : 1);
      clock.advance(100);
      await drain();
      assert.equal(attempts, 2);
      if (!confirms) assert.equal(db.listOpenNeedsOwnerFor(conn, { card_id: first }).filter((need) => need.kind === "cancel_unclear").length, 1);
      await loop.stop();
      conn.close();
    });
  }
});

function bridgeFixture(t: TestContext, conn: db.Db, withWorkerProbe = true) {
  const directory = mkdtempSync(join(tmpdir(), "cancel-bridge-"));
  const store = db.openDatabase(":memory:");
  let threadId: string;
  let messageId: string;
  let interrupted = false;
  let terminalReads = 0;
  let probes = 0;
  let workerStopped = false;
  let archivedAt: string | null = null;
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    if (url.pathname === "/.well-known/t3/environment") return Response.json({ environmentId: "test-environment" });
    if (url.pathname.endsWith("/rpc")) return Response.json({ ticket: "local-test" });
    if (url.pathname.endsWith("/shell")) return Response.json({});
    assert.equal(decodeURIComponent(url.pathname), `/api/orchestration/threads/${threadId}`);
    if (interrupted) terminalReads++;
    return Response.json({ projection: { thread: { id: threadId, projectId: "example/tasks", archivedAt }, runs: [{
      id: "native-run", threadId, userMessageId: messageId,
      status: interrupted ? "interrupted" : "running", completedAt: interrupted ? "2026-12-06T12:00:00Z" : null,
    }] } });
  });
  const webSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  class StubSocket extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(body: string) {
      const { tag, payload } = JSON.parse(body);
      if (tag === "orchestration.launchThread") {
        threadId = payload.threadId;
        messageId = payload.initialMessage.messageId;
      } else {
        assert.equal(tag, "orchestration.dispatchCommand");
        assert.equal(payload.type, "run.interrupt");
        assert.equal(payload.runId, "native-run");
        interrupted = true;
      }
      this.dispatchEvent(new MessageEvent("message", {
        data: JSON.stringify({ _tag: "Exit", requestId: "1", exit: { _tag: "Success" } }),
      }));
    }
    close() {}
  }
  Object.defineProperty(globalThis, "WebSocket", { ...webSocket, value: StubSocket });
  const endpoint = new URL(["http:", "", "127.0.0.1:1"].join("/"));
  const bridge = new T3CodeBridge({ endpoint, bearer: "test-session", store,
    installationId: db.getInstallationId(conn), reportDirectory: directory,
    workerHasStopped: withWorkerProbe ? async (target) => {
      assert.deepEqual(target, { threadId, runId: "native-run" });
      probes++;
      return { ...target, stopped: workerStopped };
    } : undefined,
  });
  t.after(() => {
    bridge.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
    Object.defineProperty(globalThis, "WebSocket", webSocket);
  });
  return { runtime: new T3CodeRuntime(bridge, () => undefined),
    get probes() { return probes; }, get terminalReads() { return terminalReads; },
    archiveThread() { archivedAt = "earlier"; },
    stopWorker() { workerStopped = true; } };
}

test("the real bridge's cached gone status cannot confirm a cancel while its worker may still be running", async (t) => {
  for (const confirms of [true, false]) {
    await t.test(confirms ? "worker stop is confirmed on the third request" : "worker never stops", async (t) => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:");
      const { batchId, first } = fixture(conn, clock);
      const bridge = bridgeFixture(t, conn);
      const { loop, errors } = setup(conn, clock, bridge.runtime, {
        safetyIntervalMs: 10, maxOutboxAttempts: 3,
        policy: (id) => {
          const policy = defaultPolicy(id);
          policy.routing.work.model = "codex/example-model";
          return policy;
        },
      });
      t.after(async () => { await loop.stop(); conn.close(); });
      startBatch(loop, batchId);
      await drain();
      const run = running(conn, first);
      const marker = `cancel:${run.launch_key}`;
      loop.accept({ type: "PullRequestObserved", card_id: first, state: "merged", number: 1, head_sha: SHA1 });
      await drain();
      assert.equal(bridge.probes, 1);
      assert.equal((await bridge.runtime.health()).cancelConfirmation, "configured");
      assert.equal((await bridge.runtime.status({ launchKey: run.launch_key, reference: run.external_ref! })).status, "gone");
      assert.equal(db.getOutboxByKey(conn, marker)?.state, "pending");
      assert.ok(db.getOpenLease(conn, run.id));

      clock.advance(10);
      await drain();
      assert.equal(bridge.probes, 2);
      assert.ok(db.listRunObservations(conn, run.id).length > 0, "the safety pass must observe the cached terminal record");
      assert.equal(db.getRun(conn, run.id)?.state, "running");
      assert.ok(db.getOpenLease(conn, run.id));
      if (confirms) bridge.stopWorker();
      clock.advance(10);
      await drain();
      assert.equal(bridge.probes, 3);
      assert.equal(bridge.terminalReads, 1);
      assert.equal(db.getOutboxByKey(conn, marker)?.state, confirms ? "sent" : "failed");
      assert.equal(db.getRun(conn, run.id)?.state, confirms ? "cancelled" : "running");
      assert.equal(db.getOpenLease(conn, run.id) === undefined, confirms);
      const needs = db.listOpenNeedsOwnerFor(conn, { card_id: first }).filter((need) => need.kind === "cancel_unclear");
      assert.equal(needs.length, confirms ? 0 : 1);
      if (!confirms) {
        assert.equal(needs[0]?.run_id, run.id);
        assert.match(needs[0]!.reason, new RegExp(`run ${run.id}.*worker.*still be running`, "i"));
      }
      clock.advance(100);
      await drain();
      assert.equal(bridge.probes, 3);
      assert.deepEqual(errors, []);
    });
  }
});

test("a bridge without a worker probe warns in Settings, retries unchecked stops, and keeps the slot", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first, worker } = fixture(conn, clock);
  const { runtime } = bridgeFixture(t, conn, false);
  const { loop } = setup(conn, clock, runtime, { maxOutboxAttempts: 2, policy: (id) => {
    const policy = defaultPolicy(id);
    policy.routing.work.model = "codex/example-model";
    return policy;
  } });
  t.after(async () => { await loop.stop(); conn.close(); });
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  const key = `cancel:${run.launch_key}`;
  loop.accept({ type: "PullRequestObserved", card_id: first, state: "merged", number: 1, head_sha: SHA1 });
  await drain();
  assert.equal(db.getOutboxByKey(conn, key)?.state, "pending");
  assert.ok(db.getOpenLease(conn, run.id));
  clock.advance(10);
  await drain();
  assert.equal(db.getOutboxByKey(conn, key)?.state, "failed");
  assert.equal(db.getOutboxByKey(conn, key)?.attempts, 2);
  assert.equal(db.getRun(conn, run.id)?.state, "running");
  assert.ok(db.getOpenLease(conn, run.id));
  const [need] = db.listOpenNeedsOwnerFor(conn, { card_id: first }).filter((entry) => entry.kind === "cancel_unclear");
  assert.equal(need?.run_id, run.id);
  assert.match(need!.reason, /worker may still be running/i);
  assert.deepEqual(await runtime.health(), { available: true, cancelConfirmation: "unchecked", identityState: "unpaired" });
  const settings = readSettings(conn, readBoardRows(conn), "UTC", DEFAULT_CHOICES);
  assert.match(settings.servers.find((host) => host.id === worker)!.line, /cancel cannot be confirmed automatically/i);
});

test("an archived active turn reaches the audited cancel decision without a polling loop", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const owner = db.insertUser(conn, "owner", clock.now());
  const bridge = bridgeFixture(t, conn);
  const { loop } = setup(conn, clock, bridge.runtime, { policy: (id) => {
    const policy = defaultPolicy(id);
    policy.routing.work.model = "codex/example-model";
    return policy;
  } });
  t.after(async () => { await loop.stop(); conn.close(); });
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  bridge.archiveThread();
  clock.advance(run.deadline_at! - clock.now());
  await drain();
  const overdue = db.listOpenNeedsOwner(conn).find((need) => need.kind === "run_overdue")!;
  assert.equal(loop.accept({ type: "OwnerDecision", need_id: overdue.id, option: "cancel_retry", user_id: owner }).reason, "applied");
  await drain();
  const key = `cancel:${run.launch_key}`;
  assert.equal(db.getOutboxByKey(conn, key)?.state, "failed");
  assert.equal(db.getOutboxByKey(conn, key)?.attempts, 1);
  assert.equal(bridge.terminalReads, 0);
  assert.ok(db.getOpenLease(conn, run.id));
  const cancel = db.listOpenNeedsOwner(conn).find((need) => need.kind === "cancel_unclear")!;
  assert.equal(loop.accept({ type: "OwnerDecision", need_id: cancel.id, option: "treat_as_gone", user_id: owner }).reason, "applied");
  assert.deepEqual(JSON.parse(db.listOwnerActions(conn, first).at(-1)!.detail!), { option: "treat_as_gone" });
  assert.equal(db.getOpenLease(conn, run.id), undefined);
});

test("look again re-arms one capped cancel round, keeps one entry, and lets the owner release the slot", async (t) => {
  const clock = new FakeClock();
  const conn = db.openDatabase(":memory:");
  const { batchId, first } = fixture(conn, clock);
  const owner = db.insertUser(conn, "owner", clock.now());
  const runtime = new FakeRuntime();
  runtime.onCancel = async () => ({ state: "unclear" });
  const { loop, errors } = setup(conn, clock, runtime, { maxOutboxAttempts: 2 });
  t.after(async () => { await loop.stop(); conn.close(); });
  startBatch(loop, batchId);
  await drain();
  const run = running(conn, first);
  const needRows = () => db.listNeedsOwnerFor(conn, { card_id: first }).filter((entry) => entry.kind === "cancel_unclear");
  const attempts = () => runtime.calls.filter((call) => call === `cancel:${run.launch_key}`).length;
  conn.exec(`CREATE TEMP TRIGGER fail_report_before_cancel BEFORE INSERT ON event
    WHEN NEW.kind = 'RunReported' AND NEW.actor = 'inbox'
    BEGIN SELECT RAISE(ABORT, 'transient report fixture'); END;`);
  persistReport(conn, run, { pr_number: 1, head_sha: SHA1, summary: "Task finished" });
  loop.wake();
  await drain();
  assert.equal(errors.length, 1);
  conn.exec("DROP TRIGGER fail_report_before_cancel");

  loop.accept({ type: "PullRequestObserved", card_id: first, state: "merged", number: 1, head_sha: SHA1 });
  await drain();
  clock.advance(10);
  await drain();
  assert.equal(attempts(), 2);
  const [need] = needRows();
  assert.ok(need);
  const now = readNow(conn, readBoardRows(conn), { timezone: "UTC", dayStart: 0, runtimes: [] });
  assert.equal(now.needs.find((entry) => entry.id === need.id)?.options.find((option) => option.id === "treat_as_gone")?.label,
    "Release after you confirm the worker stopped");
  const again = () => loop.accept({ type: "OwnerDecision", need_id: need.id, option: "look_again", user_id: owner });
  assert.equal(again().reason, "applied");
  await drain();
  assert.equal(attempts(), 3);
  again();
  await drain();
  clock.advance(10);
  await drain();
  assert.equal(attempts(), 4);
  assert.equal(db.getOutboxByKey(conn, `cancel:${run.launch_key}`)?.state, "failed");
  assert.equal(db.getBatch(conn, batchId)?.state, "running");
  assert.ok(db.getOpenLease(conn, run.id));

  assert.equal(db.getRun(conn, run.id)?.report_applied_at, null);
  assert.ok([...clock.timers.values()].every((scheduled) => scheduled > clock.now()), "a parked report leaves no retry due");
  const deadlineCount = () => db.listCardHistory(conn, first).filter((event) => event.kind === "DeadlinePassed").length;
  const before = deadlineCount();
  for (let i = 0; i < 6; i++) {
    clock.advance(100);
    await drain();
  }
  assert.equal(deadlineCount(), before);
  assert.equal(attempts(), 4);
  assert.deepEqual(needRows().map((entry) => [entry.id, entry.resolved_at]), [[need.id, null]]);
  assert.equal(db.getOutboxByKey(conn, db.alertDedupeKey(need.id))?.attempts, 1);
  assert.ok(db.getOpenLease(conn, run.id));

  assert.equal(loop.accept({ type: "OwnerDecision", need_id: need.id, option: "treat_as_gone", user_id: owner }).reason, "applied");
  await drain();
  assert.equal(db.getNeedsOwner(conn, need.id)?.resolved_by, owner);
  const release = db.listOwnerActions(conn, first).at(-1);
  assert.equal(release?.user_id, owner);
  assert.equal(release?.needs_owner_id, need.id);
  assert.deepEqual(JSON.parse(release!.detail!), { option: "treat_as_gone" });
  assert.equal(db.getRun(conn, run.id)?.state, "cancelled");
  assert.equal(db.getRun(conn, run.id)?.report_applied_at, clock.now());
  assert.equal(db.getOpenLease(conn, run.id), undefined);
  assert.equal(db.getBatch(conn, batchId)?.state, "done");
});

test("owner-confirmed label outcomes release the queue without replaying the older write", async (t) => {
  for (const applied of [true, false]) {
    await t.test(applied ? "applied" : "not applied", async () => {
      const clock = new FakeClock();
      const conn = db.openDatabase(":memory:");
      const { first } = fixture(conn, clock);
      const { loop, taskSource } = setup(conn, clock, new FakeRuntime(), { maxLookupAttempts: 1 });
      const writes: boolean[] = [];
      taskSource.setLabel = async (_repo, _issue, _label, present) => {
        writes.push(present);
        if (present) throw new Error("The add may still land");
      };
      const older = loop.enqueueStatus(first, "ambiguous-add", { kind: "label", label: "working", present: true })!;
      loop.start();
      await drain();
      const remove = loop.enqueueStatus(first, "confirmed-remove", { kind: "label", label: "WORKING", present: false })!;
      await drain();
      assert.equal(db.getOutbox(conn, older)?.state, "failed");
      assert.equal(db.getOutbox(conn, remove)?.state, "pending");
      const need = db.listOpenNeedsOwnerFor(conn, { card_id: first })[0]!;
      assert.equal(need.kind, "label_delivery_unclear");
      assert.match(need.reason, /working/i);
      assert.equal(loop.accept({ type: "OwnerDecision", need_id: need.id, option: "acknowledge", user_id: null }).reason, "invalid_option");
      const option = applied ? "label_applied" : "label_not_applied";
      assert.equal(loop.accept({ type: "OwnerDecision", need_id: need.id, option, user_id: null }).reason, "applied");
      await drain();
      assert.equal(db.getNeedsOwner(conn, need.id)?.resolution, option);
      assert.equal(db.getOutbox(conn, older)?.state, applied ? "sent" : "cancelled");
      assert.equal(db.getOutbox(conn, remove)?.state, "sent");
      assert.deepEqual(writes, [true, false]);
      await loop.stop();
      conn.close();
    });
  }
});

test("startup offers reconciliation for both open and previously acknowledged label failures from migration 9", async (t) => {
  for (const acknowledged of [false, true]) {
    await t.test(acknowledged ? "previously acknowledged" : "still open", async (t) => {
      const directory = mkdtempSync(join(tmpdir(), "label-review-"));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const file = join(directory, "state.db");
      const clock = new FakeClock();
      const old = db.openDatabase(file, { migrations: db.MIGRATIONS.slice(0, 9) });
      const { first } = fixture(old, clock);
      const label = db.enqueueOutbox(old, {
        kind: "label", dedupe_key: "prior", card_id: first,
        payload: { repo: "example/tasks", issue: 1, label: "working", present: true },
      }, clock.now())!;
      db.moveOutbox(old, label, "pending", "failed", { last_error: "lookup_unclear" });
      const cause = db.recordEvent(old, { kind: "need.opened", at: clock.now(), card_id: first, actor: "engine" });
      const legacy = db.insert(old, `INSERT INTO needs_owner
        (card_id, kind, reason, options, recommended_action, cause_event_id, opened_at, created_at)
        VALUES (:first, 'delivery_unclear', :reason, '["acknowledge"]', 'acknowledge', :cause, :at, :at)`, {
        first, reason: `Could not confirm delivery of label (outbox item ${label})`, cause, at: clock.now(),
      });
      if (acknowledged) db.resolveNeedsOwner(old, legacy, { resolution: "acknowledge", resolved_by: null, at: clock.now() });
      old.close();

      const conn = db.openDatabase(file);
      const { loop, taskSource } = setup(conn, clock, new FakeRuntime());
      const sentLabels: boolean[] = [];
      taskSource.setLabel = async (_repo, _issue, _label, present) => { sentLabels.push(present); };
      const later = loop.enqueueStatus(first, "remove", { kind: "label", label: "WORKING", present: false })!;
      loop.start();
      await drain();
      const entry = db.listOpenNeedsOwnerFor(conn, { card_id: first })[0]!;
      assert.equal(entry.outbox_id, label);
      assert.equal(entry.id === legacy, !acknowledged);
      assert.equal(db.getOutbox(conn, later)?.state, "pending");
      assert.equal(loop.accept({ type: "OwnerDecision", need_id: entry.id, option: "label_applied", user_id: null }).reason, "applied");
      await drain();
      assert.equal(db.getOutbox(conn, label)?.state, "sent");
      assert.equal(db.getOutbox(conn, later)?.state, "sent");
      assert.deepEqual(sentLabels, [false]);
      await loop.stop();
      conn.close();
    });
  }
});
