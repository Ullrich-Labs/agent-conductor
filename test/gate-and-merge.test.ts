import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import test, { after, type TestContext } from "node:test";
import * as db from "../src/db/index.ts";
import { reserveQueuePublicId } from "../src/db/queue-public-correlation.ts";
import { recordRoutingContext } from "../src/db/routing-evidence.ts";
import { updateCardTaskPullRequest, updateProjectTaskCursor } from "../src/db/task-source.ts";
import { defaultPolicy } from "../src/engine/policy.ts";
import { gateOutcome, type GateAttempt, type GateResult, type MergeCandidate } from "../src/engine/gate.ts";
import { EngineLoop, type Alert, type Clock, type GateRunner, type GitHubAdmission, type LoopOptions, type Notifier } from "../src/loop/index.ts";
import { buildSchedule, trainPrerequisiteProgress } from "../src/loop/view.ts";
import type { NowSnapshot } from "../src/now/contract.ts";
import { personalizeSnapshot } from "../src/now/projection.ts";
import type { InsightsSnapshot } from "../src/insights/contract.ts";
import { readRoutingHistory } from "../src/insights/routing-data.ts";
import { createAgentReports, FakeAgentRuntime, FakeT3CodeTransport, REPORT_PATH, RuntimeError, T3CodeRuntime, type RuntimeStart } from "../src/runtime/index.ts";
import { createQueueAdmission, createQueueAdmissionForFixture as createFixtureQueue, createRestAdmission,
  createRestAdmissionForFixture, type MergeQueueChecks } from "../src/pipeline/github-admission.ts";
import { createApp } from "../src/server/app.ts";
import { readBoardRows, readPolicy } from "../src/server/board-rows.ts";
import { decide } from "../src/server/now-commands.ts";
import { readNow } from "../src/server/now-view.ts";
import { CONNECTIONS } from "../src/server/settings-data.ts";
import { storedGitHubBearer, storedTaskSource } from "../src/server/task-source.ts";
import { GitHubTaskSource } from "../src/task-source/github.ts";
import { GitHubDispatchCancelled, GitHubHttp, SINGLE_SEND, type SingleSendTransport } from "../src/task-source/github-http.ts";
import type { ApprovalPublication, TaskSourceBatch } from "../src/task-source/source.ts";
import { gateFixture, gateSandboxUnavailable } from "./support/gate-runner.ts";
import { dispatch, ORIGIN, session } from "./support/server-http.ts";

const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const B1 = "a".repeat(40);
const B2 = "b".repeat(40);

class ManualClock implements Clock {
  time = 1_000;
  readonly timers = new Map<() => void, number>();
  now = () => this.time;

  at(at: number, wake: () => void): () => void {
    this.timers.set(wake, at);
    return () => { this.timers.delete(wake); };
  }

  advance(ms: number): void {
    this.time += ms;
    for (const [wake, at] of this.timers) {
      if (this.time < at) continue;
      this.timers.delete(wake);
      wake();
    }
  }
}

class GateDouble implements GateRunner {
  readonly jobs: { attempt: GateAttempt; signal: AbortSignal; finish(result: GateResult): void }[] = [];

  run: GateRunner["run"] = (_repo, attempt, signal) => new Promise((resolve) => {
    const stop = () => finish({ state: "failed", attempt_id: attempt.id });
    const finish = (result: GateResult) => {
      signal.removeEventListener("abort", stop);
      resolve(result);
    };
    this.jobs.push({ attempt, signal, finish });
    signal.addEventListener("abort", stop, { once: true });
  });

  pass(index: number, override: Partial<Extract<GateResult, { state: "passed" }>> = {}): void {
    const { attempt, finish } = this.jobs[index]!;
    finish({ state: "passed", attempt_id: attempt.id, checked_out_sha: attempt.candidate_sha, full_gate: true, ...override });
  }

  fail(index: number): void {
    const { attempt, finish } = this.jobs[index]!;
    finish({ state: "failed", attempt_id: attempt.id });
  }
}

class GitHubDouble implements GitHubAdmission {
  readonly heads = new Map([[1, H1], [2, H2], [3, H1]]);
  readonly branches = new Map<number, string>();
  readonly candidates = new Map<string, string>();
  readonly bases = new Map([["main", B1], ["release", B1]]);
  readonly calls: { candidate: MergeCandidate; key: string }[] = [];
  readonly lookups: string[] = [];
  readonly accepted = new Map<string, MergeCandidate>();
  readonly merged = new Map<number, MergeCandidate>();
  readonly readable = new Set([1, 2, 3]);
  readonly unmergeable = new Set<number>();
  beforeAdmission?: (candidate: MergeCandidate) => void;
  reply: "normal" | "lost" | "pending" | "absent" = "normal";
  lookupReply: "normal" | "open" | "unavailable" | "absent" = "normal";

  candidate(pr_number: number): MergeCandidate {
    const target_branch = this.branches.get(pr_number) ?? "main";
    const head_sha = this.heads.get(pr_number)!;
    const base_sha = this.bases.get(target_branch)!;
    const input = JSON.stringify([pr_number, head_sha, target_branch, base_sha]);
    const candidate_sha = this.candidates.get(input) ?? createHash("sha1").update(input).digest("hex");
    return { pr_number, head_sha, target_branch, base_sha, candidate_sha };
  }

  inspect: GitHubAdmission["inspect"] = async (_repo, pr) => {
    if (!this.readable.has(pr)) return { state: "unavailable" };
    const merged = this.merged.get(pr);
    if (merged) return { state: "merged", candidate: merged };
    const target = this.candidate(pr);
    return { state: "open", target, candidate_sha: this.unmergeable.has(pr) ? null : target.candidate_sha };
  };

  merge: GitHubAdmission["merge"] = async (_repo, candidate, key) => {
    this.calls.push({ candidate, key });
    this.beforeAdmission?.(candidate);
    const current = this.candidate(candidate.pr_number);
    // Simulate GitHub's atomic admission separately from the engine's preflight and evidence comparisons.
    if (current.head_sha !== candidate.head_sha || current.base_sha !== candidate.base_sha ||
        current.target_branch !== candidate.target_branch || current.candidate_sha !== candidate.candidate_sha) {
      return { state: "changed", observed_target: current };
    }
    assert.equal(this.accepted.has(key), false, "duplicate admission");
    if (this.reply === "absent") return { state: "unknown" };
    this.accepted.set(key, candidate);
    if (this.reply !== "pending") this.confirm(candidate);
    if (this.reply === "pending") return { state: "pending" };
    if (this.reply === "lost") throw new Error("Response lost");
    return { state: "merged", candidate };
  };

  confirm(candidate: MergeCandidate): void {
    this.merged.set(candidate.pr_number, candidate);
    this.bases.set(candidate.target_branch, candidate.candidate_sha);
  }

  lookup: GitHubAdmission["lookup"] = async (_repo, candidate, key) => {
    this.lookups.push(key);
    if (this.lookupReply === "unavailable") throw new Error("Unavailable");
    if (this.lookupReply === "open") return { state: "unknown" };
    if (this.lookupReply === "absent") return { state: "absent" };
    const merged = this.merged.get(candidate.pr_number);
    if (merged) return { state: "merged", candidate: merged };
    return { state: this.accepted.has(key) ? "pending" : "unknown" };
  };
}

// Let the engine and offline responses finish their queued work without advancing the manual clock.
async function drain(): Promise<void> { await nextTurn(); }

function setup(t: TestContext, opts: {
  cards?: number; parallelLimit?: number; file?: boolean; safetyIntervalMs?: number; waitTimeoutMs?: number;
  admission?: GitHubAdmission;
  checkpoint?: LoopOptions["checkpoint"];
  notifier?: LoopOptions["notifier"];
  runtime?: LoopOptions["runtime"];
  reporting?: LoopOptions["reporting"];
  policy?: LoopOptions["policy"];
  reviewPublication?: LoopOptions["reviewPublication"];
  taskSource?: LoopOptions["taskSource"] | ((conn: db.Db) => LoopOptions["taskSource"]);
  wrapConnection?: (conn: db.Db) => db.Db;
} = {}) {
  const folder = opts.file ? mkdtempSync(join(tmpdir(), "gate-db-")) : undefined;
  const file = folder ? join(folder, "test.sqlite") : ":memory:";
  const clock = new ManualClock();
  const github = new GitHubDouble();
  const runner = new GateDouble();
  const errors: unknown[] = [];
  function openConnection() {
    const connection = db.openDatabase(file, { now: clock.now });
    return opts.wrapConnection?.(connection) ?? connection;
  }
  let conn = openConnection();
  const project = db.insertProject(conn, { name: "Example", repo: "example/tasks" }, clock.now());
  const batch = db.insertBatch(conn, { project_id: project, name: "Batch", parallel_limit: opts.parallelLimit ?? 2 }, clock.now());
  const user = db.insertUser(conn, "owner", clock.now());
  for (let n = 1; n <= (opts.cards ?? 1); n++) {
    const card = db.insertCard(conn, { project_id: project, source_key: `${n}`, title: `Task ${n}`,
      url: `https://github.com/example/tasks/issues/${n}` }, clock.now(), "test");
    db.addCardToBatch(conn, { batch_id: batch, card_id: card, position: n }, clock.now());
    db.setCardStage(conn, card, { stage: "review", waiting_on: "agent", at: clock.now(), actor: "test" });
    db.setCardPullRequest(conn, card, { pr_number: n, head_sha: github.heads.get(n) ?? H1 });
    updateCardTaskPullRequest(conn, card, JSON.stringify([n, "open", github.heads.get(n) ?? H1]));
  }
  db.setBatchState(conn, batch, "running", clock.now());
  function engineOptions(withPipeline = true): Omit<LoopOptions, "db"> {
    const taskSource = typeof opts.taskSource === "function" ? opts.taskSource(conn) : opts.taskSource;
    return { clock, runtime: opts.runtime ?? new FakeAgentRuntime(), retryBaseMs: 10, safetyIntervalMs: opts.safetyIntervalMs ?? 1_000,
      portTimeoutMs: 100, corePipeline: withPipeline ? { github: opts.admission ?? github, runner, gateTimeoutMs: 90, waitTimeoutMs: opts.waitTimeoutMs ?? 50 } : undefined,
      checkpoint: opts.checkpoint, notifier: opts.notifier, taskSource, reviewPublication: opts.reviewPublication, reporting: opts.reporting, policy: opts.policy,
      onError: (error) => { errors.push(error); },
    };
  }
  function makeLoop(withPipeline = true) {
    return new EngineLoop({ db: conn, ...engineOptions(withPipeline) });
  }
  let loop = makeLoop();
  t.after(async () => {
    await loop.stop();
    conn.close();
    if (folder) rmSync(folder, { recursive: true });
  });
  return {
    get conn() { return conn; }, get loop() { return loop; }, clock, github, runner, errors, user, engineOptions,
    approve(card: number) {
      const { head_sha: head, pr_number: pr } = db.getCard(conn, card)!;
      const attempt = db.listCardRuns(conn, card).length + 1;
      const key = `review-${card}-${attempt}`;
      db.run(conn, `INSERT INTO run
        (card_id, kind, attempt, launch_key, state, base_sha, review_pr_number, started_at, deadline_at, created_at)
        VALUES (:card, 'review', :attempt, :key, 'running', :head, :pr, :at, :deadline, :at)`,
      { card, attempt, key, head, pr, at: clock.now(), deadline: clock.now() + 1000 });
      assert.equal(loop.accept({ type: "RunReported", card_id: card, launch_key: key,
        result: { verdict: "approve", reviewed_sha: head, findings: [] } }).reason, "applied");
    },
    async start() { loop.start(); await drain(); if (errors.length) throw errors[0]; },
    async tick(ms = 10) { clock.advance(ms); await drain(); },
    async restart(downtime = 0, withPipeline = true) {
      await loop.stop();
      if (folder) {
        conn.close();
        conn = openConnection();
      }
      clock.advance(downtime);
      loop = makeLoop(withPipeline);
      loop.start();
      await drain();
    },
    stage(card = 1) { return db.getCard(conn, card)!.stage; },
    attempts(card = 1) {
      return db.all<GateAttempt>(conn, "SELECT * FROM gate_attempt WHERE card_id = :card ORDER BY id", { card });
    },
    needs(kind: string) { return db.listOpenNeedsOwner(conn).filter((need) => need.kind === kind); },
    intentCount() { return db.one<{ count: number }>(conn, "SELECT count(*) AS count FROM merge_intent")!.count; },
    decide(kind: string, option: string) {
      const need = db.listOpenNeedsOwner(conn).find((entry) => entry.kind === kind);
      assert.ok(need);
      const card = need.card_id && db.getCard(conn, need.card_id);
      const pull_request = option === "continue_new_pr" && card && card.pr_number !== null
        ? { number: card.pr_number, headSha: card.head_sha } : undefined;
      assert.equal(loop.accept({ type: "OwnerDecision", need_id: need.id, option, user_id: user, pull_request }).reason, "applied");
    },
  };
}

test("failed gate dispatches fresh bounded triage through the report and read APIs", async (t) => {
  const requests: RuntimeStart[] = [];
  const transport = new FakeT3CodeTransport();
  const ensureRun = transport.ensureRun.bind(transport);
  transport.ensureRun = (request) => {
    requests.push(request);
    return ensureRun(request);
  };
  const f = setup(t, { runtime: new T3CodeRuntime(transport, () => undefined), parallelLimit: 2 });
  const host = db.insertHost(f.conn, { name: "Agent host" }, f.clock.now(), null);
  const worker = db.addSlot(f.conn, host, "worker", f.clock.now(), null);
  const operator = session(f.conn, "triage-operator", "operator", f.clock.now());
  const reports = createAgentReports(f.conn, Buffer.alloc(32, 91), f.clock.now);
  const app = createApp(f.conn, {
    origins: [ORIGIN], now: f.clock.now, bearerPost: reports.route,
    engine: { ...f.engineOptions(), reporting: { url: ORIGIN + REPORT_PATH, credential: reports.bridgeCredential } },
  });
  t.after(() => app.close());
  f.approve(1);
  await app.start();
  await drain();
  const attempt = f.runner.jobs[0]!.attempt;
  const syntheticToken = "ghp_" + "a".repeat(36);
  const privatePath = ["", "home", "sample", "checkout"].join("/");
  const excerpt = [
    "not ok 1 - loads the stored card", "AssertionError: expected a card", syntheticToken, privatePath,
    "APP_SECRET=" + "short-value", "x".repeat(900),
  ].join("\n");
  f.runner.jobs[0]!.finish({
    state: "failed", attempt_id: attempt.id, checked_out_sha: attempt.candidate_sha, log_excerpt: excerpt,
    failing_tests: ["loads the stored card", syntheticToken, privatePath],
  });
  await drain();
  assert.equal(requests.length, 0, "a free worker slot cannot grant triage");
  assert.equal(db.listOpenLeases(f.conn).some((lease) => lease.host_slot_id === worker), false);
  const initial = (await dispatch(app.handler, "/api/now", operator)).json<NowSnapshot>();
  const need = initial.needs.find((entry) => entry.kind === "gate_failed")!;
  assert.ok(need.options.some((option) => option.id === "retry_gate" && option.enabled));

  const reviewer = db.addSlot(f.conn, host, "reviewer", f.clock.now(), null);
  await f.tick(1_000);
  assert.equal(requests.length, 0, "leave the last reviewer slot free");
  db.addSlot(f.conn, host, "reviewer", f.clock.now(), null);
  await f.tick(1_000);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.resume, undefined);
  assert.equal(requests[0]?.worktree, undefined);
  assert.equal(requests[0]?.reportOnly, true);
  assert.match(requests[0]!.prompt, new RegExp(H1));
  assert.match(requests[0]!.prompt, /loads the stored card/);
  assert.match(requests[0]!.prompt, /AssertionError: expected a card/);
  for (const value of [syntheticToken, privatePath, "short-value", "x".repeat(801), requests[0]!.reporting!.token]) {
    assert.ok(!requests[0]!.prompt.includes(value));
  }
  assert.equal(db.listOpenLeases(f.conn)[0]?.host_slot_id, reviewer);

  async function report(request: RuntimeStart, result: unknown) {
    const run = db.getRunByLaunchKey(f.conn, request.launchKey)!;
    const { launch_key } = run;
    const body = { version: 1, report_id: randomUUID(), run_id: run.id, card_id: 1,
      launch_key, role: "triage", status: "done", result };
    const send = () => dispatch(app.handler, REPORT_PATH, {
      method: "POST", body, headers: { authorization: "Bearer " + request.reporting!.token }, sendOrigin: false,
    });
    assert.equal((await send()).statusCode, 204);
    await drain();
    return run.id;
  }

  const advice = { category: "change_defect", confidence: "high", reason: "The card assertion failed.", next_step: "Inspect the card lookup." };
  const firstRun = await report(requests[0]!, advice);
  assert.equal(db.getRun(f.conn, firstRun)?.state, "succeeded");
  assert.equal(db.getOpenLease(f.conn, firstRun), undefined);
  assert.deepEqual(JSON.parse(db.getRun(f.conn, firstRun)!.result!), advice);
  const now = (await dispatch(app.handler, "/api/now", operator)).json<NowSnapshot>();
  assert.equal(now.needs.find((entry) => entry.id === need.id)?.triage?.category, "change_defect");
  assert.equal(now.cards[0]?.detail.runs.find((run) => run.id === firstRun)?.triage?.headSha, H1);
  assert.equal(f.stage(), "gate");
  assert.equal(f.runner.jobs.length, 1);
  assert.equal(f.github.calls.length, 0);

  const retry = await dispatch(app.handler, `/api/needs/${need.id}/decide`, {
    ...operator, method: "POST", body: { optionId: "retry_gate" },
  });
  assert.equal(retry.statusCode, 202);
  await f.tick();
  f.runner.fail(1);
  await drain();
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.resume, undefined);
  assert.notEqual(requests[1]?.launchKey, requests[0]?.launchKey);
  assert.match(requests[1]!.prompt, /"prior_attempts":\[\{"candidate_sha":/);
  const secondRun = await report(requests[1]!, { category: "unlisted", raw: syntheticToken });
  assert.notEqual(db.getRun(f.conn, secondRun)?.external_ref, db.getRun(f.conn, firstRun)?.external_ref);
  assert.equal(JSON.parse(db.getRun(f.conn, secondRun)!.result!).category, "unknown");
  assert.ok(!db.getRun(f.conn, secondRun)!.result!.includes(syntheticToken));
  const insights = (await dispatch(app.handler, "/api/insights", operator)).json<InsightsSnapshot>();
  assert.deepEqual(insights.triage.map(({ category }) => category), ["unknown", "change_defect"]);
  assert.deepEqual(insights.triageCounts, { completed: 2, unknown: 1 });
  await f.tick(1_000);
  assert.equal(requests.length, 2, "one run per failure survives subsequent scheduling ticks");
  assert.equal(f.github.calls.length, 0);
  assert.deepEqual(f.errors, []);
  await app.close();
});

test("retrying a gate cancels its outstanding advice without waiting for a report", async (t) => {
  const runtime = new FakeAgentRuntime();
  const f = setup(t, { runtime, cards: 2, parallelLimit: 2,
    reporting: { url: ORIGIN + REPORT_PATH, credential: () => "fixture" } });
  const host = db.insertHost(f.conn, { name: "Agent host" }, f.clock.now(), null);
  db.addSlot(f.conn, host, "reviewer", f.clock.now(), null);
  db.addSlot(f.conn, host, "reviewer", f.clock.now(), null);
  db.addSlot(f.conn, host, "reviewer", f.clock.now(), null);
  f.approve(1);
  await f.start();
  f.runner.fail(0);
  await drain();
  const [review] = db.listOpenRuns(f.conn);
  assert.equal(review?.card_id, 2, "triage leaves the last batch seat free even with two free reviewer slots");
  const reviewKey = review!.launch_key;
  assert.equal(f.loop.accept({ type: "RunReported", card_id: 2, launch_key: reviewKey,
    result: { verdict: "changes", reviewed_sha: H2, findings: [] } }).reason, "applied");
  await drain();
  const triage = db.listOpenRuns(f.conn).find((run) => run.kind === "triage")!;
  assert.ok(triage);
  await f.restart();
  assert.equal(db.listOpenRuns(f.conn).find((run) => run.kind === "triage")?.id, triage.id);
  assert.equal(runtime.starts, 2);
  f.decide("gate_failed", "retry_gate");
  await f.tick();
  assert.equal(f.runner.jobs.length, 2);
  assert.equal(db.getRun(f.conn, triage.id)?.state, "cancelled");
  const triageKey = triage.launch_key;
  assert.equal(f.loop.accept({ type: "RunReported", card_id: 1, launch_key: triageKey,
    result: { category: "environment", confidence: "high", reason: "Old result", next_step: "Check environment" } }).reason, "late");
  assert.equal(f.github.calls.length, 0);
  assert.deepEqual(f.errors, []);
});

test("Retry gate proceeds through a lost triage start and unconfirmed cancellation", async (t) => {
  let lookupUnavailable = true;
  let stopUnconfirmed = true;
  const runtime = new FakeAgentRuntime();
  const list = runtime.list.bind(runtime);
  const cancel = runtime.cancel.bind(runtime);
  runtime.list = (launch) => lookupUnavailable ? Promise.reject(new RuntimeError("unclear")) : list(launch);
  runtime.cancel = (handle) => stopUnconfirmed
    ? Promise.resolve({ workerProcess: "unchecked", backgroundProcesses: "unchecked" }) : cancel(handle);
  const f = setup(t, { runtime, safetyIntervalMs: 10,
    reporting: { url: ORIGIN + REPORT_PATH, credential: () => "fixture" },
    policy(id) {
      const policy = defaultPolicy(id);
      return { ...policy, deadlines: { ...policy.deadlines, unknown: 30, cancel: 20 } };
    },
  });
  const host = db.insertHost(f.conn, { name: "Agent host" }, f.clock.now(), null);
  for (let i = 0; i < 2; i++) db.addSlot(f.conn, host, "reviewer", f.clock.now(), null);
  f.approve(1);
  await f.start();
  runtime.failNextStart("lost-reply");
  f.runner.fail(0);
  await drain();
  const [triage] = db.listOpenRuns(f.conn);
  assert.equal(triage?.state, "unknown");
  await f.tick(30);
  assert.ok(db.getRun(f.conn, triage!.id)?.cancel_requested_at);
  assert.ok(db.getOpenLease(f.conn, triage!.id));
  assert.deepEqual(db.listOpenNeedsOwner(f.conn).map((need) => need.kind), ["gate_failed"]);

  f.decide("gate_failed", "retry_gate");
  await f.tick();
  assert.equal(f.runner.jobs.length, 2);
  assert.equal(db.getCard(f.conn, 1)?.hold, "none");
  assert.ok(db.getOpenLease(f.conn, triage!.id));
  lookupUnavailable = false;
  for (let i = 0; i < 4; i++) await f.tick();
  assert.equal(db.getRun(f.conn, triage!.id)?.error_class, "cancel_unconfirmed");
  assert.ok(db.getOpenLease(f.conn, triage!.id));
  assert.deepEqual(db.listOpenNeedsOwner(f.conn), []);
  assert.equal(db.getCard(f.conn, 1)?.hold, "none");
  stopUnconfirmed = false;
  for (let i = 0; i < 3; i++) await f.tick();
  assert.equal(db.getRun(f.conn, triage!.id)?.state, "cancelled");
  assert.equal(db.getOpenLease(f.conn, triage!.id), undefined);
  assert.equal(runtime.starts, 1);
  assert.deepEqual(f.errors, []);
});

test("a base move invalidates a failed gate and cancels its triage", async (t) => {
  const f = setup(t, { reporting: { url: ORIGIN + REPORT_PATH, credential: () => "fixture" } });
  const host = db.insertHost(f.conn, { name: "Agent host" }, f.clock.now(), null);
  for (let i = 0; i < 2; i++) db.addSlot(f.conn, host, "reviewer", f.clock.now(), null);
  f.approve(1);
  await f.start();
  f.runner.fail(0);
  await drain();
  const [triage] = db.listOpenRuns(f.conn);
  assert.equal(triage?.kind, "triage");
  f.github.bases.set("main", B2);
  await f.tick();
  assert.ok(f.attempts()[0]?.invalidated_at);
  assert.equal(f.attempts()[1]?.base_sha, B2);
  assert.equal(f.runner.jobs.length, 2);
  assert.equal(db.getRun(f.conn, triage!.id)?.state, "cancelled");
  assert.equal(db.getOpenLease(f.conn, triage!.id), undefined);
  assert.equal(db.getCard(f.conn, 1)?.hold, "none");
  assert.deepEqual(f.errors, []);
});

for (const point of ["before_claim", "claim_committed"] as const) {
  test(`disabling triage at ${point} stops dispatch and releases the unused lease`, async (t) => {
    const runtime = new FakeAgentRuntime();
    const f = setup(t, { runtime, reporting: { url: ORIGIN + REPORT_PATH, credential: () => "fixture" },
      policy: () => readPolicy(conn),
      checkpoint(step, row) {
        if (step === point && row.kind === "launch" && db.getRun(conn, row.run_id!)?.kind === "triage") {
          db.setSetting(conn, "policy.gate_triage", false, 1_000, null);
        }
      },
    });
    const conn: db.Db = f.conn;
    const host = db.insertHost(conn, { name: "Agent host" }, f.clock.now(), null);
    for (let i = 0; i < 2; i++) db.addSlot(conn, host, "reviewer", f.clock.now(), null);
    f.approve(1);
    await f.start();
    f.runner.fail(0);
    await drain();
    const triage = db.listCardRuns(conn, 1).find((run) => run.kind === "triage");
    assert.ok(triage, "the scheduler reserved triage before the setting changed");
    assert.ok(triage.state === "cancelled" || triage.state === "failed");
    assert.equal(runtime.starts, 0);
    assert.deepEqual(db.listOpenLeases(conn), []);
    assert.deepEqual(db.listOpenNeedsOwner(conn).map((need) => need.kind), ["gate_failed"]);
    assert.deepEqual(f.errors, []);
  });
}

test("G1 records full gate evidence and sends only after a pass on the exact candidate", async (t) => {
  const f = setup(t);
  f.approve(1);
  await f.start();
  const candidate = f.github.candidate(1);
  const gate = f.attempts()[0]!;
  for (const [key, value] of Object.entries(candidate)) assert.equal(gate[key as keyof MergeCandidate], value);
  assert.equal(f.intentCount(), 0);
  f.loop.accept({ type: "RunReported", card_id: 1, launch_key: "review-1-1",
    result: { state: "passed", checked_out_sha: candidate.candidate_sha } });
  assert.equal(f.intentCount(), 0);
  f.runner.pass(0);
  await drain();
  assert.equal(f.attempts()[0]!.state, "passed");
  f.github.beforeAdmission = () => {
    assert.equal(f.intentCount(), 1);
    assert.equal(db.listOutboxInState(f.conn, "sending").filter((row) => row.kind === "merge").length, 1);
  };
  await f.tick();
  await f.tick();
  assert.deepEqual(f.github.calls.map((call) => call.candidate), [candidate]);
  assert.equal(f.stage(), "done");
  assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, 1);
  assert.deepEqual(f.errors, []);
});

test("review publication shares the outbox without blocking gated merge or overwriting a newer head capture", async (t) => {
  for (const outcome of ["confirmed merge", "displaced approval preflight"] as const) {
    await t.test(outcome, async (t) => {
      let finishApproval!: (result: ApprovalPublication) => void;
      let startApproval!: () => void;
      const approvalStarted = new Promise<void>((resolve) => { startApproval = resolve; });
      const approvalResult = new Promise<ApprovalPublication>((resolve) => { finishApproval = resolve; });
      const summaries: string[] = [];
      const f = setup(t, {
        taskSource: {
          readChanges: async () => ({ issues: [], unavailable: [], pullRequests: [], cursor: { since: null, validators: {} } }),
          findComment: async () => null,
          postComment: async (_repo, _pull, body) => { summaries.push(body); },
          setLabel: async () => {}, setState: async () => {},
        },
        reviewPublication: { reviewer: {
          postApproval: async () => {
            startApproval();
            return approvalResult;
          },
          findApproval: async () => null,
        } },
      });
      try {
        f.approve(1);
        await f.start();
        await approvalStarted;
        assert.equal(f.stage(), "gate");
        assert.equal(f.runner.jobs.length, 1);
        assert.equal(summaries.length, 1);
        assert.match(summaries[0], new RegExp(H1));
        assert.equal(db.listOutboxInState(f.conn, "sending").filter(({ kind }) => kind === "review_approval").length, 1);

        if (outcome === "confirmed merge") {
          f.runner.pass(0);
          await f.tick();
          await f.tick();
          assert.equal(f.stage(), "done");
          assert.equal(f.github.calls.length, 1);
          assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, 1);
        } else {
          f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "open", head_sha: H1 });
          finishApproval({ state: "skipped", pull: { number: 1, state: "open", headSha: H2 } });
          await drain();
          const card = db.getCard(f.conn, 1)!;
          assert.equal(card.stage, "review");
          assert.equal(card.head_sha, H1);
          assert.equal(card.task_pull_request, JSON.stringify([1, "open", H1]));
          assert.notEqual(f.attempts()[0]!.invalidated_at, null);
          assert.equal(f.intentCount(), 0);
          assert.equal(db.listOutboxInState(f.conn, "cancelled").filter(({ kind }) => kind === "review_approval").length, 1);
        }
        assert.deepEqual(f.errors, []);
      } finally {
        finishApproval({ state: "skipped" });
      }
    });
  }
});

test("G1 and G4 reject partial, wrong-commit, and wrong-attempt reports", async (t) => {
  for (const kind of ["partial", "commit", "attempt"] as const) {
    await t.test(kind, async (t) => {
      const f = setup(t);
      f.approve(1);
      await f.start();
      const { attempt, finish } = f.runner.jobs[0]!;
      if (kind === "partial") {
        finish({ state: "passed", attempt_id: attempt.id, checked_out_sha: attempt.candidate_sha, full_gate: false } as unknown as GateResult);
      } else {
        f.runner.pass(0, kind === "commit" ? { checked_out_sha: B2 } : { attempt_id: attempt.id + 1 });
      }
      await drain();
      await f.tick(90);
      assert.equal(f.attempts()[0]!.state, "failed");
      assert.equal(f.needs("gate_failed").length, 1);
      assert.equal(f.intentCount(), 0);
      assert.equal(f.github.calls.length, 0);
    });
  }
});

test("G2 head change voids review and the late old pass; a new review is required", async (t) => {
  const f = setup(t);
  f.approve(1);
  await f.start();
  f.github.heads.set(1, H2);
  // The regular task observation invalidates approval even before the gate polls GitHub.
  f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "open", head_sha: H2 });
  f.runner.pass(0);
  assert.equal(f.stage(), "review");
  assert.equal(db.one(f.conn, "SELECT * FROM gate_review WHERE invalidated_at IS NULL"), undefined);
  assert.notEqual(f.attempts()[0]!.invalidated_at, null);
  assert.equal(f.intentCount(), 0);
  f.approve(1);
  await f.tick();
  assert.equal(f.attempts()[1]!.head_sha, H2);
  assert.equal(f.attempts()[1]!.state, "running");
  assert.equal(f.github.calls.length, 0);
  assert.deepEqual(f.errors, []);
});

for (const { description, merged, preflight } of [
  { description: "open candidate", merged: false, preflight: false },
  { description: "merged candidate", merged: true, preflight: false },
  { description: "merge preflight", merged: true, preflight: true },
]) {
  test(`G2 a changed head in an incomplete ${description} voids approval`, async (t) => {
    const f = setup(t);
    f.approve(1);
    await f.start();
    f.runner.pass(0);
    await drain();
    assert.equal(f.attempts()[0]!.state, "passed");
    if (preflight) await f.tick();
    assert.equal(f.intentCount(), preflight ? 1 : 0);

    const inspect = f.github.inspect;
    f.github.inspect = async () => {
      f.github.inspect = inspect;
      const candidate = { ...f.github.candidate(1), head_sha: H2, base_sha: "" };
      return merged ? { state: "merged", candidate } : { state: "open", target: candidate, candidate_sha: null };
    };
    await f.tick();
    await f.tick();
    await f.tick();

    assert.equal(f.github.calls.length, 0, "a later complete H1 read cannot revive the pass");
    assert.equal(f.stage(), "review");
    assert.notEqual(f.attempts()[0]!.invalidated_at, null);
    assert.deepEqual(f.errors, []);
  });
}

test("G2 replacement pull request requires review even at the same head", async (t) => {
  const f = setup(t);
  f.approve(1);
  await f.start();
  f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "closed", head_sha: H1 });
  f.decide("pr_closed", "continue_new_pr");
  f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 3, state: "open", head_sha: H1 });
  f.runner.pass(0);
  assert.equal(f.stage(), "review");
  assert.equal(f.intentCount(), 0);
  f.approve(1);
  await f.tick();
  assert.equal(f.attempts()[1]!.pr_number, 3);
});

test("G2 a review dispatched for a replaced pull request cannot authorize its replacement at the same head", async (t) => {
  const f = setup(t);
  const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
  db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
  await f.start();
  const { launch_key: oldKey, state: oldState } = db.listCardRuns(f.conn, 1)[0]!;
  assert.equal(oldState, "running");

  f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "closed", head_sha: H1 });
  f.decide("pr_closed", "continue_new_pr");
  f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 3, state: "open", head_sha: H1 });
  assert.equal(f.loop.accept({ type: "RunReported", card_id: 1, launch_key: oldKey,
    result: { verdict: "approve", reviewed_sha: H1, findings: [] } }).reason, "applied");
  await f.tick();
  assert.equal(f.stage(), "review");
  assert.equal(f.runner.jobs.length, 0);
  assert.equal(f.github.calls.length, 0);

  const { launch_key: newKey, state: newState } = db.listCardRuns(f.conn, 1)[1]!;
  assert.equal(newState, "running");
  assert.equal(f.loop.accept({ type: "RunReported", card_id: 1, launch_key: newKey,
    result: { verdict: "approve", reviewed_sha: H1, findings: [] } }).reason, "applied");
  await f.tick();
  assert.equal(f.runner.jobs[0]!.attempt.pr_number, 3);
  assert.deepEqual(f.errors, []);
});

test("G3 base moves during the gate; the review is kept and the old pass is ignored", async (t) => {
  const f = setup(t);
  const run = f.runner.run;
  let finishOld!: () => void;
  const cleanup = new Promise<void>((resolve) => { finishOld = resolve; });
  f.runner.run = async (...args) => {
    if (f.runner.jobs.length > 0) return run(...args);
    await run(...args);
    await cleanup;
    const attempt = args[1];
    return { state: "passed", attempt_id: attempt.id, checked_out_sha: attempt.candidate_sha, full_gate: true };
  };
  f.approve(1);
  await f.start();
  f.github.bases.set("main", B2);
  await f.tick();
  assert.deepEqual(f.runner.jobs.map(({ signal }) => signal.aborted), [true]);
  assert.equal(f.attempts().length, 1, "no replacement is reserved while the old job is cleaning up");
  finishOld();
  await drain();
  assert.deepEqual(f.runner.jobs.map(({ signal }) => signal.aborted), [true, false]);
  const [old, current] = f.attempts();
  assert.notEqual(old!.invalidated_at, null);
  assert.equal(current!.state, "running");
  assert.equal(current!.base_sha, B2);
  assert.notEqual(old!.candidate_sha, current!.candidate_sha);
  assert.equal(gateOutcome(old!, { state: "passed", attempt_id: old!.id, checked_out_sha: old!.candidate_sha, full_gate: true }, f.clock.now()), undefined);
  assert.equal(f.intentCount(), 0);
  assert.equal(db.all(f.conn, "SELECT * FROM gate_review WHERE invalidated_at IS NULL").length, 1);
});

test("G3 gate replacement waits for rejected cleanup and surfaces a hung runner", async (t) => {
  for (const cleanup of ["rejects", "hangs"] as const) {
    await t.test(cleanup, async (t) => {
      const f = setup(t);
      const run = f.runner.run;
      let rejectCleanup!: (reason: Error) => void;
      const settling = new Promise<never>((_resolve, reject) => { rejectCleanup = reject; });
      f.runner.run = async (...args) => {
        if (f.runner.jobs.length > 0) return run(...args);
        await run(...args);
        return settling;
      };
      f.approve(1);
      await f.start();
      f.github.bases.set("main", B2);
      await f.tick();
      assert.equal(f.runner.jobs.length, 1, "the superseded runner still owns the slot");
      assert.equal(f.runner.jobs[0]!.signal.aborted, true);

      f.github.bases.set("main", "c".repeat(40));
      if (cleanup === "hangs") {
        await f.tick(49);
        assert.equal(f.needs("gate_failed").length, 0);
        await f.tick(1);
        assert.equal(f.needs("gate_failed").length, 1, "runner cleanup has a bounded deadline");
        const need = f.needs("gate_failed")[0]!;
        assert.equal(need.recommended_action, "retry_gate");
        assert.match(need.reason, /did not stop/);
        assert.equal(f.runner.jobs.length, 1);
        f.decide("gate_failed", "retry_gate");
        await f.tick();
        assert.equal(f.runner.jobs.length, 1, "an owner retry still waits for runner cleanup");
        assert.equal(f.needs("gate_failed").length, 1);
      }
      rejectCleanup(new Error("Runner stopped"));
      await drain();
      if (cleanup === "hangs") {
        assert.equal(f.needs("gate_failed").length, 0, "cleanup recovery clears the expired wait");
      }
      assert.equal(f.runner.jobs.length, 2);
      assert.equal(f.runner.jobs[1]!.attempt.base_sha, f.github.bases.get("main"));
      assert.deepEqual(f.errors, []);
    });
  }
});

test("G3 repeated base changes exhaust the automatic gate restarts until the owner retries", async (t) => {
  const f = setup(t, { file: true });
  f.approve(1);
  await f.start();

  for (const base of [B2, "c".repeat(40), "d".repeat(40)]) {
    f.github.bases.set("main", base);
    await f.tick();
  }

  assert.equal(f.runner.jobs.length, 3, "the third invalidation must wait for the owner");
  assert.ok(f.runner.jobs.every(({ signal }) => signal.aborted), "no superseded gate is still live");
  const need = f.needs("gate_failed")[0];
  assert.ok(need);
  assert.equal(need.recommended_action, "retry_gate");
  assert.match(need.reason, /changed too often/);
  assert.equal(f.github.calls.length, 0);

  await f.restart();
  await f.tick(50);
  assert.equal(f.runner.jobs.length, 3);
  assert.equal(f.needs("gate_failed")[0]?.id, need.id);

  f.decide("gate_failed", "retry_gate");
  await f.tick();
  assert.equal(f.runner.jobs.length, 4);
  assert.equal(f.runner.jobs[3]!.attempt.base_sha, f.github.bases.get("main"));
  const candidate = f.github.candidate(1);
  f.runner.pass(3);
  await drain();
  await f.tick();
  await f.tick();
  assert.equal(f.stage(), "done");
  assert.deepEqual(f.github.calls.map((call) => call.candidate), [candidate]);
  assert.deepEqual(f.errors, []);
});

test("G3 failed gates count toward the automatic restart budget across base changes and restart", async (t) => {
  const f = setup(t, { file: true });
  f.approve(1);
  await f.start();

  for (const [index, base] of [B2, "c".repeat(40), "d".repeat(40)].entries()) {
    f.runner.fail(index);
    await drain();
    assert.equal(f.needs("gate_failed").length, 1);
    f.github.bases.set("main", base);
    await f.tick();
  }
  assert.equal(f.runner.jobs.length, 3, "failed attempts consume the same budget as superseded attempts");
  const need = f.needs("gate_failed")[0]!;
  assert.equal(need.recommended_action, "retry_gate");
  assert.match(need.reason, /changed too often/);
  await f.restart();
  f.github.bases.set("main", "e".repeat(40));
  await f.tick();
  assert.equal(f.needs("gate_failed")[0]?.id, need.id);
  assert.equal(f.runner.jobs.length, 3);

  f.decide("gate_failed", "retry_gate");
  await f.restart();
  assert.equal(f.runner.jobs.length, 4);
  assert.equal(f.runner.jobs[3]!.attempt.base_sha, f.github.bases.get("main"));
  assert.equal(f.github.calls.length, 0);
  assert.deepEqual(f.errors, []);
});

test("G3 owner retry starts a fresh budget when inspection opened the gate without a prior wait", async (t) => {
  const f = setup(t);
  f.approve(1);
  f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "closed", head_sha: H1 });
  await f.start(); // Admission inspection observes the reopened PR and starts its gate.
  f.runner.fail(0);
  await drain();
  f.decide("gate_failed", "retry_gate");
  await f.tick();
  for (const base of [B2, "c".repeat(40)]) {
    f.github.bases.set("main", base);
    await f.tick();
  }
  assert.equal(f.runner.jobs.length, 4, "owner retry starts a full gate budget");
  assert.equal(f.needs("gate_failed").length, 0);
  assert.deepEqual(f.errors, []);
});

test("G3 a gate with a cancelled merge intent still counts toward the automatic restart budget", async (t) => {
  const f = setup(t);
  const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
  db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
  f.github.lookupReply = "absent";
  f.github.merge = async () => { throw new Error("Transport failed"); };
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  await f.tick();
  assert.equal(f.stage(), "review", "proven absence cancels the delivery and requests fresh review");
  await approveFreshReview(f);
  await f.tick();
  for (const base of [B2, "c".repeat(40)]) {
    f.github.bases.set("main", base);
    await f.tick();
  }
  assert.equal(f.runner.jobs.length, 3);
  assert.equal(f.needs("gate_failed")[0]?.recommended_action, "retry_gate");
  assert.deepEqual(f.errors, []);
});

test("G4 restart fails a running gate immediately and interrupted attempts count toward the cap", async (t) => {
  const f = setup(t, { file: true });
  f.approve(1);
  await f.start();

  for (const [index, base] of [B2, "c".repeat(40), "d".repeat(40)].entries()) {
    const attempt = f.attempts()[index]!;
    assert.equal(attempt.state, "running");
    await f.restart(1);
    assert.ok(f.clock.now() < attempt.deadline_at);
    assert.equal(f.attempts()[index]!.state, "failed");
    assert.equal(f.attempts()[index]!.deadline_at, attempt.deadline_at);
    assert.match(f.needs("gate_failed")[0]!.reason, /interrupted/i);

    f.github.bases.set("main", base);
    await f.tick();
  }

  assert.equal(f.runner.jobs.length, 3);
  assert.equal(f.attempts().length, 3);
  assert.match(f.needs("gate_failed")[0]!.reason, /changed too often/);
  f.decide("gate_failed", "retry_gate");
  await f.tick();
  assert.equal(f.runner.jobs.length, 4);
  assert.equal(f.attempts()[3]!.state, "running");
  assert.equal(f.github.calls.length, 0);
  assert.deepEqual(f.errors, []);
});

test("G4 elapsed deadline survives reopening SQLite and retry uses a new attempt", async (t) => {
  const f = setup(t, { file: true });
  f.approve(1);
  await f.start();
  const first = f.attempts()[0]!;
  assert.equal(first.deadline_at, f.clock.now() + 90);
  await f.restart(90);
  assert.equal(f.attempts()[0]!.deadline_at, first.deadline_at);
  assert.equal(f.attempts()[0]!.state, "failed");
  assert.equal(f.needs("gate_failed").length, 1);
  assert.equal(f.needs("gate_failed")[0]!.recommended_action, "retry_gate");
  await f.tick(100);
  assert.equal(f.needs("gate_failed").length, 1);
  assert.equal(f.github.calls.length, 0);
  f.decide("gate_failed", "retry_gate");
  await f.tick();
  const retry = f.attempts()[1]!;
  assert.notEqual(retry.id, first.id);
  assert.ok(retry.deadline_at > first.deadline_at);
  f.runner.pass(0);
  await drain();
  assert.equal(f.attempts()[1]!.state, "running");
  f.runner.fail(1);
  await drain();
  assert.equal(f.attempts()[1]!.state, "failed");
  assert.equal(f.needs("gate_failed").length, 1);
  assert.equal(f.github.calls.length, 0);
  assert.deepEqual(f.errors, []);
});

test("M1 the first card keeps its place through confirmation and the follower gates the new base", async (t) => {
  const f = setup(t, { cards: 2 });
  const first = f.github.candidate(1);
  f.github.reply = "pending";
  f.approve(1);
  f.approve(2);
  await f.start();
  f.runner.pass(1);
  await drain();
  await f.tick();
  assert.equal(f.intentCount(), 0);
  const now = readNow(f.conn, readBoardRows(f.conn), { timezone: "UTC", dayStart: 0, runtimes: [] });
  assert.match(now.cards.find((card) => card.id === 2)!.waiting.text, /#1/);
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  await f.tick();
  assert.deepEqual(f.github.calls.map((call) => call.candidate.pr_number), [1]);
  assert.equal(f.intentCount(), 1);
  assert.equal(f.stage(1), "merge");
  f.github.confirm(first);
  await f.tick();
  await f.tick();
  assert.equal(f.stage(1), "done");
  assert.equal(f.stage(2), "gate");
  assert.equal(f.attempts(2)[1]!.base_sha, first.candidate_sha);
  assert.equal(f.github.calls.length, 1);
  f.github.reply = "normal";
  f.runner.pass(2);
  await drain();
  await f.tick();
  await f.tick();
  assert.equal(f.stage(2), "done");
  assert.deepEqual(f.github.calls.map((call) => call.candidate.pr_number), [1, 2]);
  assert.deepEqual(f.errors, []);
});

test("M2 head, base and retarget races at admission cannot merge a stale candidate", async (t) => {
  for (const change of ["head", "base", "retarget"] as const) {
    await t.test(change, async (t) => {
      const f = setup(t);
      const first = f.github.candidate(1);
      f.approve(1);
      await f.start();
      f.runner.pass(0);
      await drain();
      await f.tick();
      f.github.beforeAdmission = () => {
        if (change === "head") f.github.heads.set(1, H2);
        if (change === "base") f.github.bases.set("main", B2);
        if (change === "retarget") f.github.branches.set(1, "release");
      };
      await f.tick();
      assert.deepEqual(f.github.calls.map((call) => call.candidate), [first]);
      assert.equal(f.github.accepted.size, 0);
      assert.equal(f.stage(), change === "head" ? "review" : "gate");
      assert.notEqual(f.attempts()[0]!.invalidated_at, null);
      assert.equal(db.one<{ resolution: string }>(f.conn, "SELECT resolution FROM merge_intent")?.resolution, "changed");
      if (change !== "head") {
        assert.equal(f.attempts()[1]!.state, "running");
        assert.equal(f.attempts()[1]!.target_branch, change === "retarget" ? "release" : "main");
        assert.equal(f.attempts()[1]!.base_sha, change === "base" ? B2 : B1);
      }
      assert.deepEqual(f.errors, []);
    });
  }
});

async function approveFreshReview(f: ReturnType<typeof setup>): Promise<void> {
  let review = db.getOpenRun(f.conn, 1);
  if (review?.base_sha === H2) {
    const { launch_key } = review;
    f.loop.accept({ type: "RunReported", card_id: 1, launch_key,
      result: { verdict: "approve", reviewed_sha: H2, findings: [] } });
    await drain();
    review = db.getOpenRun(f.conn, 1);
  }
  assert.ok(review?.kind === "review" && review.state === "running");
  assert.equal(review.base_sha, H1);
  const { launch_key } = review;
  assert.equal(f.loop.accept({ type: "RunReported", card_id: 1, launch_key,
    result: { verdict: "approve", reviewed_sha: H1, findings: [] } }).reason, "applied");
  assert.equal(f.stage(), "gate");
}

test("M2 a head round trip after claim cancels delivery before calling GitHub", async (t) => {
  let claimed = false;
  const f = setup(t, { checkpoint(step, row) {
    if (step !== "claim_committed" || row.kind !== "merge" || claimed) return;
    claimed = true;
    queueMicrotask(() => {
      for (const head_sha of [H2, H1]) {
        f.github.heads.set(1, head_sha);
        f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "open", head_sha });
      }
    });
  } });
  const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
  db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();

  assert.equal(claimed, true);
  assert.equal(f.github.calls.length, 0);
  assert.equal(f.github.lookups.length, 0);
  assert.equal(db.listOutboxInState(f.conn, "cancelled").filter((row) => row.kind === "merge").length, 1);
  assert.equal(f.stage(), "review");
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H1);

  await approveFreshReview(f);
  await f.tick();
  f.runner.pass(1);
  await drain();
  await f.tick();
  await f.tick();
  assert.equal(f.github.calls.length, 1);
  assert.equal(f.stage(), "done");
  assert.deepEqual(f.errors, []);
});

test("M2 a delayed task poll cannot replace the head observed at admission", async (t) => {
  let releasePoll!: () => void;
  const held = new Promise<void>((release) => { releasePoll = release; });
  let snapshot: TaskSourceBatch | undefined;
  const f = setup(t, { taskSource: {
    readChanges: async (_repo, _cursor, { pullRequests }) => {
      const batch: TaskSourceBatch = { cursor: { since: null, validators: {} }, issues: [], unavailable: [],
        pullRequests: pullRequests.map((number) => ({ number, state: "open", headSha: f.github.heads.get(number)! })) };
      snapshot = batch;
      await held;
      return batch;
    },
    findComment: async () => null, postComment: async () => {}, setLabel: async () => {}, setState: async () => {},
  } });
  const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
  db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
  f.github.beforeAdmission = () => { f.github.heads.set(1, H2); };
  f.approve(1);
  await f.start();
  assert.deepEqual(snapshot?.pullRequests, [{ number: 1, state: "open", headSha: H1 }]);
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();

  assert.equal(f.github.calls.length, 1);
  const review = db.getOpenRun(f.conn, 1);
  assert.ok(review?.kind === "review" && review.state === "running");
  assert.equal(review.base_sha, H2);
  releasePoll();
  await drain();
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H2, "keep the newer head after the delayed poll");
  const { launch_key } = review;
  assert.equal(f.loop.accept({ type: "RunReported", card_id: 1, launch_key,
    result: { verdict: "approve", reviewed_sha: H2, findings: [] } }).reason, "applied");
  assert.equal(f.stage(), "gate", "count approval for the newer head");
  assert.deepEqual(f.errors, []);
});

function conditionalPullSource(head: () => string, requests: (string | null)[], conditional = true,
  holdResponse?: (request: number, sha: string) => Promise<void> | undefined): GitHubTaskSource {
  return new GitHubTaskSource("test", { fetch: async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/issues")) return Response.json([]);
    if (path.endsWith("/issues/1")) return new Response(null, { status: 404 });
    assert.ok(path.endsWith("/pulls/1"));
    const sha = head();
    const etag = `"${sha}"`;
    const validator = new Headers(init?.headers).get("if-none-match");
    requests.push(validator);
    const held = holdResponse?.(requests.length, sha);
    if (held) await held;
    if (conditional && validator === etag) return new Response(null, { status: 304 });
    return Response.json({ number: 1, state: "open", head: { sha } }, { headers: { etag } });
  } });
}

for (const { scenario, disabled, batchOnly } of [
  { scenario: "the project is disabled", disabled: true, batchOnly: false },
  { scenario: "the sync revision changes", disabled: false, batchOnly: false },
  { scenario: "the project is disabled before a batch-only response", disabled: true, batchOnly: true },
]) {
  test(`G2 a head returned after ${scenario} still voids approval`, async (t) => {
    let polledHead = H1;
    let releasePoll!: () => void;
    const held = new Promise<void>((release) => { releasePoll = release; });
    const requests: (string | null)[] = [];
    const source = conditionalPullSource(() => polledHead, requests, true, (request) => request === 2 ? held : undefined);
    if (batchOnly) {
      const readChanges = source.readChanges.bind(source);
      source.readChanges = (repo, cursor, targets, signal, remainingMs, poll) =>
        readChanges(repo, cursor, targets, signal, remainingMs, poll);
    }
    const f = setup(t, { taskSource: source, safetyIntervalMs: 20 });
    const project = db.getCard(f.conn, 1)!.project_id;
    f.approve(1);
    await f.start();
    f.runner.pass(0);
    await drain();
    await f.tick();
    assert.equal(f.intentCount(), 1);

    // Pause preflight so the poll response is the only observation of H2.
    let releasePreflight!: () => void;
    const preflight = new Promise<void>((release) => { releasePreflight = release; });
    const inspect = f.github.inspect;
    f.github.inspect = async (...args) => {
      await preflight;
      return inspect(...args);
    };
    try {
      polledHead = H2;
      await f.tick();
      assert.deepEqual(requests, [null, `"${H1}"`]);
      if (disabled) db.setProjectEnabled(f.conn, project, false, f.clock.now());
      else updateProjectTaskCursor(f.conn, project, { since: null, validators: {} });
      polledHead = H1;
      releasePoll();
      await drain();
      if (disabled) db.setProjectEnabled(f.conn, project, true, f.clock.now());
      releasePreflight();
      await drain();
      await f.tick();
      await f.tick();

      assert.equal(f.github.calls.length, 0, "a fresh H1 preflight cannot revive the pass");
      assert.equal(f.stage(), "review");
      assert.equal(db.getCard(f.conn, 1)?.head_sha, H1);
      assert.notEqual(f.attempts()[0]!.invalidated_at, null);
      assert.deepEqual(f.errors, []);
    } finally {
      releasePoll();
      releasePreflight();
      await drain();
    }
  });
}

for (const { name, stored, replacementState } of [
  { name: "second PR", stored: false, replacementState: null },
  { name: "second PR through the stored-credential adapter", stored: true, replacementState: null },
  { name: "second replacement page", stored: false, replacementState: "open" },
  { name: "second page after a closed summary", stored: false, replacementState: "closed" },
]) {
  test(`M2 a head change observed before waiting for the ${name} blocks merge delivery`, async (t) => {
    let holdNextResponse = false;
    let nextResponsePending = false;
    let releaseNextResponse!: () => void;
    const held = new Promise<void>((release) => { releaseNextResponse = release; });
    const wait = async () => {
      nextResponsePending = true;
      await held;
      nextResponsePending = false;
    };
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/issues")) return Response.json([]);
      if (/\/issues\/[12]$/.test(url.pathname)) return new Response(null, { status: 404 });
      if (replacementState !== null && url.pathname.endsWith(`/commits/${H2}/pulls`)) {
        if (!holdNextResponse) return Response.json([]);
        if (url.searchParams.get("page") === "2") {
          await wait();
          return Response.json([]);
        }
        f.github.heads.set(1, H2);
        return Response.json([{ number: 1, state: replacementState, head: { sha: H2 } }], {
          headers: { link: "<?page=2>; rel=\"next\"" },
        });
      }
      const number = Number(url.pathname.split("/").at(-1));
      assert.ok(url.pathname.endsWith(`/pulls/${number}`) && (number === 1 || number === 2));
      if (replacementState === null && holdNextResponse) {
        if (number === 1) f.github.heads.set(1, H2);
        else await wait();
      }
      return Response.json({ number, state: "open", head: { sha: f.github.heads.get(number) } });
    };
    const f = setup(t, { cards: 2, safetyIntervalMs: 20, taskSource: (conn) => {
      if (!stored) return new GitHubTaskSource("test", { fetch: fetcher });
      const name = CONNECTIONS[0].secretName;
      db.putSecret(conn, { name, key_version: 1, ciphertext: Buffer.alloc(32), nonce: Buffer.alloc(12) }, 1_000, null);
      return storedTaskSource(conn, { useStored: (_name, use) => use(Buffer.from("fixture")) }, fetcher);
    } });
    if (replacementState !== null) {
      db.setCardPullRequest(f.conn, 2, { pr_number: null, head_sha: H2 });
      updateCardTaskPullRequest(f.conn, 2, null);
    }
    f.approve(1);
    await f.start();
    f.runner.pass(0);
    await drain();
    await f.tick();
    assert.equal(f.intentCount(), 1);

    let releasePreflight!: () => void;
    const preflight = new Promise<void>((release) => { releasePreflight = release; });
    const inspect = f.github.inspect;
    f.github.inspect = async (...args) => {
      await preflight;
      return inspect(...args);
    };

    try {
      holdNextResponse = true;
      await f.tick();
      assert.equal(nextResponsePending, true, "the source parsed the changed head before the next request");
      f.github.heads.set(1, H1);
      releasePreflight();
      await drain();
      await f.tick();
      await f.tick();

      assert.equal(nextResponsePending, true);
      assert.equal(f.github.calls.length, 0, "the witnessed head change blocks merge while the next request is pending");
      assert.equal(f.stage(), "review");
      assert.notEqual(f.attempts()[0]!.invalidated_at, null);
    } finally {
      releasePreflight();
      releaseNextResponse();
      await drain();
    }
    assert.deepEqual(f.errors, []);
  });
}

test("G2 a captured head change requires fresh review in either response order", async (t) => {
  for (const conditional of [false, true]) {
    for (const pollFirst of [false, true]) {
      await t.test(`${conditional ? "304" : "200"}, ${pollFirst ? "poll" : "inspection"} returns first`, async (t) => {
        const requests: (string | null)[] = [];
        let releasePoll!: () => void;
        const poll = new Promise<void>((release) => { releasePoll = release; });
        const source = conditionalPullSource(() => f.github.heads.get(1)!, requests, conditional,
          (request) => request === 2 ? poll : undefined);
        const f = setup(t, { taskSource: source, safetyIntervalMs: 20 });
        const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
        db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
        f.approve(1);
        await f.start();
        assert.deepEqual(requests, [null]);

        const inspect = f.github.inspect;
        let releaseInspection!: () => void;
        const held = new Promise<void>((release) => { releaseInspection = release; });
        let capturedHead: string | undefined;
        f.github.inspect = async (...args) => {
          f.github.inspect = inspect;
          const snapshot = await inspect(...args);
          if (snapshot.state === "open") capturedHead = snapshot.target.head_sha;
          await held;
          return snapshot;
        };
        f.github.heads.set(1, H2);
        await f.tick();
        assert.equal(capturedHead, H2);
        f.github.heads.set(1, H1);
        await f.tick();
        assert.deepEqual(requests, [null, `"${H1}"`]);
        (pollFirst ? releasePoll : releaseInspection)();
        await drain();
        (pollFirst ? releaseInspection : releasePoll)();
        await drain();

        f.runner.pass(0);
        await drain();
        await f.tick();
        await f.tick();
        assert.equal(f.github.calls.length, 0, "the displaced approval cannot deliver a merge");
        assert.equal(db.getCard(f.conn, 1)?.head_sha, H1, "keep the newer head");
        assert.equal(f.stage(), "review");
        assert.equal(db.one(f.conn, "SELECT 1 FROM gate_review WHERE invalidated_at IS NULL"), undefined);
        assert.notEqual(f.attempts()[0]!.invalidated_at, null);

        await approveFreshReview(f);
        await f.tick();
        f.runner.pass(1);
        await drain();
        await f.tick();
        await f.tick();
        assert.equal(f.github.calls.length, 1);
        assert.equal(f.stage(), "done");
        assert.deepEqual(f.errors, []);
      });
    }
  }
});

test("G2 an older task poll can void approval without replacing the newer head", async (t) => {
  let polledHead = H1;
  let releasePoll!: () => void;
  const poll = new Promise<void>((release) => { releasePoll = release; });
  const requests: (string | null)[] = [];
  const source = conditionalPullSource(() => polledHead, requests, true, (request, sha) => {
    if (request !== 2) return;
    assert.equal(sha, H2);
    return poll;
  });
  const f = setup(t, { taskSource: source, safetyIntervalMs: 20 });
  f.approve(1);
  await f.start();
  polledHead = H2;
  await f.tick(20);
  assert.deepEqual(requests, [null, `"${H1}"`]);
  polledHead = H1;
  await f.tick();
  releasePoll();
  await drain();

  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  assert.equal(f.github.calls.length, 0);
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H1);
  assert.equal(f.stage(), "review");
  assert.notEqual(f.attempts()[0]!.invalidated_at, null);
  assert.deepEqual(f.errors, []);
});

test("G2 a newer full poll still applies after an older inspection changes the head", async (t) => {
  let releaseInspection!: () => void;
  const inspection = new Promise<void>((release) => { releaseInspection = release; });
  let releasePoll!: () => void;
  const poll = new Promise<void>((release) => { releasePoll = release; });
  const requests: (string | null)[] = [];
  const source = conditionalPullSource(() => f.github.heads.get(1)!, requests, true, () => poll);
  const f = setup(t, { taskSource: source });
  const inspect = f.github.inspect;
  f.github.inspect = async (...args) => {
    const snapshot = inspect(...args);
    f.github.heads.set(1, H1);
    await inspection;
    return snapshot;
  };
  f.approve(1);
  f.github.heads.set(1, H2);
  await f.start();
  assert.deepEqual(requests, [null]);

  releaseInspection();
  await drain();
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H2);
  releasePoll();
  await drain();
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H1);
  assert.equal(f.stage(), "review");
  assert.deepEqual(f.errors, []);
});

test("G2 a newer 304 confirms the cached head after an older inspection changes it", async (t) => {
  let releaseInspection!: () => void;
  const inspection = new Promise<void>((release) => { releaseInspection = release; });
  let releasePoll!: () => void;
  const poll = new Promise<void>((release) => { releasePoll = release; });
  const requests: (string | null)[] = [];
  const source = conditionalPullSource(() => f.github.heads.get(1)!, requests, true,
    (request) => request === 2 ? poll : undefined);
  const f = setup(t, { taskSource: source, safetyIntervalMs: 20 });
  f.approve(1);
  await f.start();
  assert.deepEqual(requests, [null]);

  const inspect = f.github.inspect;
  f.github.inspect = async (...args) => {
    const snapshot = await inspect(...args);
    await inspection;
    return snapshot;
  };
  f.github.heads.set(1, H2);
  await f.tick();
  f.github.heads.set(1, H1);
  await f.tick();
  assert.deepEqual(requests, [null, `"${H1}"`]);

  releaseInspection();
  await drain();
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H2);

  releasePoll();
  await drain();
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H1, "apply or re-fetch the confirmed head without waiting for another cycle");
  assert.equal(f.stage(), "review");
  assert.deepEqual(f.errors, []);
});

test("G1 ten cycles of newer same-head task polls allow the gate to start", async (t) => {
  const requests: (string | null)[] = [];
  const source = conditionalPullSource(() => f.github.heads.get(1)!, requests);
  const f = setup(t, { taskSource: source, safetyIntervalMs: 10 });
  const inspect = f.github.inspect;
  const releases: (() => void)[] = [];
  f.github.inspect = async (...args) => {
    const snapshot = await inspect(...args);
    await new Promise<void>((release) => { releases.push(release); });
    return snapshot;
  };

  f.approve(1);
  await f.start();
  let firstGateCycle: number | undefined;
  for (let cycle = 0; cycle < 10; cycle++) {
    if (cycle > 0) await f.tick();
    assert.equal(requests.length, cycle + 1);
    assert.equal(requests[cycle], cycle === 0 ? null : `"${H1}"`);
    assert.equal(releases.length, cycle + 1);
    releases[cycle]!();
    await drain();
    if (f.runner.jobs.length > 0) firstGateCycle ??= cycle + 1;
  }

  assert.equal(f.runner.jobs.length, 1, "same-head polls must not starve the gate");
  assert.equal(firstGateCycle, 1);
  assert.equal(f.runner.jobs[0]!.attempt.candidate_sha, f.github.candidate(1).candidate_sha);
  assert.deepEqual(f.errors, []);
});

test("M2 a newer same-head task poll does not block valid merge preflight evidence", async (t) => {
  const requests: (string | null)[] = [];
  const source = conditionalPullSource(() => f.github.heads.get(1)!, requests);
  const f = setup(t, { taskSource: source, safetyIntervalMs: 20 });
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  assert.equal(f.intentCount(), 1);

  const inspect = f.github.inspect;
  let releasePreflight!: () => void;
  f.github.inspect = async (...args) => {
    const snapshot = await inspect(...args);
    await new Promise<void>((release) => { releasePreflight = release; });
    return snapshot;
  };
  await f.tick();
  assert.deepEqual(requests, [null, `"${H1}"`]);
  assert.equal(f.github.calls.length, 0);
  releasePreflight();
  await drain();

  assert.equal(f.github.calls.length, 1);
  assert.equal(f.stage(), "done");
  assert.deepEqual(f.errors, []);
});

test("G2 a delayed same-head inspection cannot use a replacement approval", async (t) => {
  const f = setup(t);
  f.approve(1);
  await f.start();

  const inspect = f.github.inspect;
  let releaseInspection!: () => void;
  f.github.inspect = async (...args) => {
    f.github.inspect = inspect;
    const snapshot = await inspect(...args);
    await new Promise<void>((release) => { releaseInspection = release; });
    return snapshot;
  };
  await f.tick();
  for (const head_sha of [H2, H1]) {
    f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "open", head_sha });
  }
  f.github.bases.set("main", B2);
  f.approve(1);

  releaseInspection();
  await drain();
  assert.equal(f.runner.jobs.length, 1, "the new approval needs its own candidate inspection");

  await f.tick();
  assert.equal(f.runner.jobs.length, 2);
  assert.equal(f.runner.jobs[1]!.attempt.base_sha, B2);
  assert.deepEqual(f.errors, []);
});

test("M2 a delayed rejection voids the attempt while keeping the head from a newer poll", async (t) => {
  let releaseAdmission!: () => void;
  const admission = new Promise<void>((release) => { releaseAdmission = release; });
  const requests: (string | null)[] = [];
  const source = conditionalPullSource(() => f.github.heads.get(1)!, requests);
  const f = setup(t, { taskSource: source, safetyIntervalMs: 40 });
  const merge = f.github.merge;
  f.github.merge = async (...args) => {
    f.github.heads.set(1, H2);
    const result = await merge(...args);
    f.github.heads.set(1, H1);
    await admission;
    return result;
  };
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  assert.equal(f.github.calls.length, 1);
  await f.tick(20);
  assert.deepEqual(requests, [null, `"${H1}"`]);
  releaseAdmission();
  await drain();

  assert.equal(db.getCard(f.conn, 1)?.head_sha, H1);
  assert.equal(f.stage(), "review", "the rejection still requires a fresh approval");
  assert.notEqual(f.attempts()[0]!.invalidated_at, null);
  assert.deepEqual(f.errors, []);
});

test("M2 a newer rejection can update the attached head after an older poll voids the attempt", async (t) => {
  const H3 = "3".repeat(40);
  let releasePoll!: () => void;
  const poll = new Promise<void>((release) => { releasePoll = release; });
  let releasePreflight!: () => void;
  const preflight = new Promise<void>((release) => { releasePreflight = release; });
  let releaseAdmission!: () => void;
  const admission = new Promise<void>((release) => { releaseAdmission = release; });
  const requests: (string | null)[] = [];
  const source = conditionalPullSource(() => f.github.heads.get(1)!, requests, true,
    (request) => request === 2 ? poll : undefined);
  const f = setup(t, { taskSource: source, safetyIntervalMs: 20 });
  const merge = f.github.merge;
  f.github.merge = async (...args) => {
    f.github.heads.set(1, H2);
    const result = await merge(...args);
    await admission;
    return result;
  };
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();

  const inspect = f.github.inspect;
  f.github.inspect = async (...args) => {
    f.github.inspect = inspect;
    const snapshot = inspect(...args);
    f.github.heads.set(1, H3);
    await preflight;
    return snapshot;
  };
  await f.tick();
  assert.deepEqual(requests, [null, `"${H1}"`]);
  releasePreflight();
  await drain();
  assert.equal(f.github.calls.length, 1);

  releasePoll();
  await drain();
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H3);
  assert.notEqual(f.attempts()[0]!.invalidated_at, null);

  releaseAdmission();
  await drain();
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H2, "keep the newer head from admission");
  assert.equal(f.stage(), "review");
  assert.deepEqual(f.errors, []);
});

test("M2 a head recorded at admission invalidates the pull validator across restart", async (t) => {
  const requests: (string | null)[] = [];
  const source = conditionalPullSource(() => f.github.heads.get(1)!, requests);
  const f = setup(t, { file: true, taskSource: source });
  const merge = f.github.merge;
  f.github.merge = async (...args) => {
    f.github.heads.set(1, H2);
    const result = await merge(...args);
    f.github.heads.set(1, H1);
    return result;
  };
  f.approve(1);
  await f.start();
  assert.deepEqual(requests, [null]);
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();

  assert.equal(f.github.calls.length, 1);
  assert.equal(f.stage(), "review");
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H2);
  await f.restart();
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H1, "review the head recovered by the first poll after restart");
  assert.deepEqual(requests, [null, null], "re-fetch without the obsolete validator");
  assert.equal(f.stage(), "review");
  assert.deepEqual(f.errors, []);
});

test("M2 replacement review uses the current head after an admission rejection", async (t) => {
  for (const evidence of ["observed target", "unknown cause"]) {
    await t.test(evidence, async (t) => {
      const f = setup(t);
      const merge = f.github.merge;
      f.github.beforeAdmission = () => {
        f.github.heads.set(1, H2);
        if (evidence === "unknown cause") f.github.readable.delete(1);
      };
      if (evidence === "unknown cause") {
        f.github.merge = async (...args) => {
          const result = await merge(...args);
          assert.equal(result.state, "changed");
          return { state: "changed" };
        };
      }
      const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
      db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
      f.approve(1);
      await f.start();
      f.runner.pass(0);
      await drain();
      await f.tick();
      await f.tick();
      assert.equal(f.github.calls.length, 1);
      assert.equal(f.stage(), "review");

      if (evidence === "unknown cause") {
        assert.equal(db.listCardRuns(f.conn, 1).length, 1, "wait for a fresh PR observation");
        f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "open", head_sha: H2 });
        await drain();
      }
      const review = db.getOpenRun(f.conn, 1);
      assert.ok(review?.kind === "review" && review.state === "running");
      const { launch_key } = review;
      const report = f.loop.accept({ type: "RunReported", card_id: 1, launch_key,
        result: { verdict: "changes", reviewed_sha: H1, findings: [{ severity: "major", title: "Obsolete finding" }] } });
      assert.equal(report.reason, "applied");
      assert.equal(f.stage(), "review", "obsolete findings must not move the card to fix");
      assert.equal(review.base_sha, H2, "request review of the current head");
      assert.equal(db.getRun(f.conn, review.id)?.error_class, "review_commit_mismatch");
      assert.deepEqual(f.errors, []);
    });
  }
});

test("M2 GitHub inspection resumes review after a restart without a task source", async (t) => {
  const f = setup(t, { file: true });
  const merge = f.github.merge;
  f.github.beforeAdmission = () => {
    f.github.heads.set(1, H2);
    f.github.readable.delete(1);
  };
  f.github.merge = async (...args) => {
    assert.equal((await merge(...args)).state, "changed");
    return { state: "changed" };
  };
  const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
  db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  assert.equal(f.stage(), "review");
  assert.equal(db.getOpenRun(f.conn, 1), undefined, "wait for an observation after rejection");

  await f.restart();
  f.github.readable.add(1);
  for (let interval = 0; interval < 5; interval++) await f.tick(1_000);
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H2, "inspection supplies the fresh head");
  const review = db.getOpenRun(f.conn, 1);
  assert.ok(review?.kind === "review" && review.state === "running");
  assert.equal(review.base_sha, H2);
  assert.equal(f.runner.jobs.length, 1);
  assert.equal(f.github.calls.length, 1);
  assert.deepEqual(f.errors, []);
});

test("M2 an admission rejection at a different head requires fresh review even if the old head returns", async (t) => {
  for (const evidence of ["observed target", "incomplete target", "unknown cause"]) {
    await t.test(evidence, async (t) => {
      const f = setup(t);
      const merge = f.github.merge;
      f.github.merge = async (...args) => {
        if (f.github.calls.length > 0) return merge(...args);
        f.github.heads.set(1, H2);
        const result = await merge(...args);
        f.github.heads.set(1, H1);
        assert.equal(result.state, "changed");
        if (evidence === "unknown cause") return { state: "changed" };
        if (evidence === "incomplete target" && result.observed_target) {
          return { ...result, observed_target: { ...result.observed_target, base_sha: "" } };
        }
        return result;
      };
      const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
      db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
      f.approve(1);
      await f.start();
      f.runner.pass(0);
      await drain();
      await f.tick();
      await f.tick();
      assert.equal(f.github.calls.length, 1);
      assert.equal(f.github.accepted.size, 0);
      assert.equal(f.stage(), "review");
      assert.equal(f.runner.jobs.length, 1);

      const displacedReview = db.getOpenRun(f.conn, 1);
      f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "open", head_sha: H1 });
      if (evidence !== "unknown cause") {
        assert.ok(displacedReview);
        assert.equal(displacedReview.base_sha, H2);
        const { launch_key } = displacedReview;
        assert.equal(f.loop.accept({ type: "RunReported", card_id: 1, launch_key,
          result: { verdict: "changes", reviewed_sha: H2, findings: [] } }).reason, "applied");
        assert.equal(f.stage(), "review");
        assert.equal(db.getRun(f.conn, displacedReview.id)?.error_class, "stale_commit");
      }
      await drain();
      const review = db.listCardRuns(f.conn, 1).find((run) => run.state === "running");
      assert.ok(review);
      const { launch_key } = review;
      assert.equal(f.loop.accept({ type: "RunReported", card_id: 1, launch_key,
        result: { verdict: "approve", reviewed_sha: H1, findings: [] } }).reason, "applied");
      await f.tick();
      f.runner.pass(1);
      await drain();
      await f.tick();
      await f.tick();
      assert.equal(f.stage(), "done");
      assert.equal(f.github.calls.length, 2);
      assert.deepEqual(f.errors, []);
    });
  }
});

test("M2 preflight checks head and base even if GitHub still shows the old candidate SHA", async (t) => {
  for (const change of ["head", "base"] as const) {
    await t.test(change, async (t) => {
      const f = setup(t);
      const first = f.github.candidate(1);
      f.approve(1);
      await f.start();
      f.runner.pass(0);
      await drain();
      await f.tick();
      assert.equal(f.intentCount(), 1);
      if (change === "head") f.github.heads.set(1, H2);
      else f.github.bases.set("main", B2);
      const current = f.github.candidate(1);
      // Exercise the tuple independently from candidate identity.
      f.github.candidates.set(JSON.stringify([1, current.head_sha, current.target_branch, current.base_sha]), first.candidate_sha);
      await f.tick();
      assert.equal(f.github.calls.length, 0);
      assert.equal(f.stage(), change === "head" ? "review" : "gate");
      assert.deepEqual(f.errors, []);
    });
  }
});

test("M2 a head seen only at merge preflight voids approval even if the old head returns", async (t) => {
  const f = setup(t);
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  assert.equal(f.intentCount(), 1);

  const inspect = f.github.inspect;
  f.github.inspect = async (...args) => {
    f.github.inspect = inspect;
    f.github.heads.set(1, H2);
    try {
      return await inspect(...args);
    } finally {
      f.github.heads.set(1, H1);
    }
  };
  await f.tick();
  await f.tick();
  assert.equal(f.stage(), "review");
  assert.equal(f.runner.jobs.length, 1);
  assert.equal(f.github.calls.length, 0);
  assert.deepEqual(f.errors, []);
});

test("M2 a preflight that witnessed a different head voids approval after a newer poll", async (t) => {
  const requests: (string | null)[] = [];
  const source = conditionalPullSource(() => f.github.heads.get(1)!, requests);
  const f = setup(t, { taskSource: source, safetyIntervalMs: 20 });
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  assert.equal(f.intentCount(), 1);

  const inspect = f.github.inspect;
  let releasePreflight!: () => void;
  const preflight = new Promise<void>((release) => { releasePreflight = release; });
  f.github.inspect = async (...args) => {
    f.github.inspect = inspect;
    f.github.heads.set(1, H2);
    const snapshot = inspect(...args);
    f.github.heads.set(1, H1);
    await preflight;
    return snapshot;
  };
  await f.tick();
  assert.deepEqual(requests, [null, `"${H1}"`]);
  releasePreflight();
  await drain();
  await f.tick();
  await f.tick();

  assert.equal(f.github.calls.length, 0);
  assert.equal(f.stage(), "review");
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H1);
  assert.notEqual(f.attempts()[0]!.invalidated_at, null);
  assert.deepEqual(f.errors, []);
});

test("M3 records lost acceptance and restart without sending a duplicate", async (t) => {
  let crash = false;
  const f = setup(t, { file: true, checkpoint: (step, row) => {
    if (row.kind === "merge" && step === "delivery_returned" && !crash) {
      crash = true;
      throw new Error("Lost before settlement");
    }
  } });
  f.github.reply = "lost";
  f.github.lookupReply = "open";
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  await f.tick();
  assert.equal(f.stage(), "merge");
  assert.equal(f.github.calls.length, 1);
  assert.equal(crash, true);
  await f.restart();
  assert.equal(f.stage(), "merge");
  f.github.lookupReply = "normal";
  await f.tick();
  await f.tick();
  assert.equal(f.stage(), "done");
  assert.equal(f.github.calls.length, 1);
  assert.equal(f.intentCount(), 1);
  assert.equal(db.all(f.conn, "SELECT * FROM merge_observation").length, 1);
  assert.equal(db.listOutboxInState(f.conn, "sent").filter((row) => row.kind === "merge").length, 1);
});

test("M4 an open PR or unavailable lookup preserves uncertainty; only proven absence permits a retry", async (t) => {
  const f = setup(t);
  f.github.reply = "absent";
  f.github.lookupReply = "open";
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  await f.tick();
  f.github.lookupReply = "unavailable";
  await f.tick();
  assert.equal(f.github.calls.length, 1);
  assert.equal(f.stage(), "merge");
  f.github.lookupReply = "absent";
  await f.tick();
  assert.equal(f.github.calls.length, 1);
  f.github.reply = "normal";
  await f.tick();
  assert.equal(f.github.calls.length, 1);
  f.decide("merge_wait", "check_merge");
  await f.tick();
  assert.equal(f.stage(), "done");
  assert.equal(f.github.calls.length, 2);
  assert.equal(f.github.calls[0]!.key, f.github.calls[1]!.key);
  assert.equal(f.intentCount(), 1);
  assert.deepEqual(f.errors, []);
});

test("M4 a timed-out admission requires a fresh review even when lookup proves absence", async (t) => {
  const f = setup(t, { file: true });
  const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
  db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
  let releaseReply!: () => void;
  const held = new Promise<void>((release) => { releaseReply = release; });
  const deliver = f.github.merge;
  f.github.merge = async (...args) => {
    const result = await deliver(...args);
    await held;
    return result;
  };
  f.github.beforeAdmission = () => {
    f.github.heads.set(1, H2);
    f.github.beforeAdmission = undefined;
  };
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  assert.equal(f.github.calls.length, 1);
  await f.tick(100);
  assert.equal(db.listOutboxInState(f.conn, "unknown").filter((row) => row.kind === "merge").length, 1);
  f.github.heads.set(1, H1);
  releaseReply();
  await drain();

  await f.restart();
  f.github.lookupReply = "absent";
  f.decide("merge_wait", "check_merge");
  await f.tick();
  await f.tick();
  assert.equal(f.github.calls.length, 1, "absence and an H1 preflight cannot reuse the original approval");
  assert.equal(f.stage(), "review");
  assert.notEqual(f.attempts()[0]!.invalidated_at, null);

  await approveFreshReview(f);
  await f.tick();
  f.runner.pass(1);
  await drain();
  await f.tick();
  await f.tick();
  assert.equal(f.github.calls.length, 2);
  assert.notEqual(f.github.calls[0]!.key, f.github.calls[1]!.key);
  assert.equal(f.stage(), "done");
  assert.deepEqual(f.errors, []);
});

for (const source of ["merge reply", "lookup"]) {
  test(`M4 an incomplete ${source} with a changed head requires fresh review after proven absence`, async (t) => {
    const f = setup(t);
    const incomplete = { ...f.github.candidate(1), head_sha: H2, base_sha: "" };
    f.github.reply = "absent";
    if (source === "merge reply") {
      const merge = f.github.merge;
      f.github.merge = async (...args) => {
        const result = await merge(...args);
        return f.github.calls.length === 1 ? { state: "merged", candidate: incomplete } : result;
      };
    } else {
      const lookup = f.github.lookup;
      f.github.lookup = async (...args) => {
        const result = await lookup(...args);
        return f.github.lookups.length === 1 ? { state: "merged", candidate: incomplete } : result;
      };
    }
    const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
    db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
    f.approve(1);
    await f.start();
    f.runner.pass(0);
    await drain();
    await f.tick();
    await f.tick();
    await f.tick();

    assert.equal(f.github.calls.length, 1);
    assert.equal(db.listOutboxInState(f.conn, "unknown").filter((row) => row.kind === "merge").length, 1);
    assert.equal(db.one(f.conn, "SELECT * FROM merge_observation"), undefined);
    const invalidatedAt = f.attempts()[0]!.invalidated_at;

    f.github.lookupReply = "absent";
    f.github.reply = "normal";
    await f.tick();
    await f.tick();
    assert.equal(f.github.calls.length, 1, "the return to H1 cannot reuse the original pass");
    assert.notEqual(invalidatedAt, null, "the incomplete reply already voided the gate");
    assert.ok(db.one(f.conn, `SELECT 1 FROM event WHERE kind = 'CorePipeline'
      AND json_extract(data, '$.fact.witnessed_head_sha') = :head`, { head: H2 }));
    assert.equal(db.one<{ resolution: string }>(f.conn, "SELECT resolution FROM merge_intent")?.resolution, "cancelled");
    assert.equal(f.stage(), "review");
    assert.equal(db.one(f.conn, "SELECT * FROM gate_review WHERE invalidated_at IS NULL"), undefined);

    const review = db.getOpenRun(f.conn, 1);
    assert.ok(review?.kind === "review" && review.base_sha === H1);
    const { launch_key } = review;
    assert.equal(f.loop.accept({ type: "RunReported", card_id: 1, launch_key,
      result: { verdict: "approve", reviewed_sha: H1, findings: [] } }).reason, "applied");
    await f.tick();
    assert.equal(f.attempts()[1]!.head_sha, H1);
    assert.equal(f.github.calls.length, 1, "the fresh review still requires a fresh gate pass");
    f.runner.pass(1);
    await drain();
    await f.tick();
    await f.tick();
    assert.equal(f.stage(), "done");
    assert.equal(f.github.calls.length, 2);
    assert.notEqual(f.github.calls[0]!.key, f.github.calls[1]!.key);
    assert.deepEqual(f.errors, []);
  });
}

test("M4 definitive absence rechecks the base before a retry", async (t) => {
  const f = setup(t);
  f.github.reply = "absent";
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  f.github.lookupReply = "absent";
  await f.tick();
  f.github.bases.set("main", B2);
  await f.tick();
  assert.equal(f.github.calls.length, 1);
  assert.equal(f.attempts()[1]!.base_sha, B2);
  assert.equal(f.stage(), "gate");
  assert.deepEqual(f.errors, []);
});

test("M4 repeated task polls report an unverified external merge after approval is revoked", async (t) => {
  let pull: TaskSourceBatch["pullRequests"][number] = { number: 1, state: "open", headSha: H1 };
  const f = setup(t, { safetyIntervalMs: 10, taskSource: {
    readChanges: async () => ({ cursor: { since: null, validators: {} }, issues: [], unavailable: [],
      pullRequests: [pull] }),
    findComment: async () => null, postComment: async () => {}, setLabel: async () => {}, setState: async () => {},
  } });
  f.github.readable.delete(1);
  f.approve(1);
  await f.start();
  pull = { number: 1, state: "merged", headSha: H2 };
  await f.tick();
  assert.equal(f.stage(), "review");
  assert.equal(db.one(f.conn, "SELECT * FROM gate_review WHERE invalidated_at IS NULL"), undefined);
  await f.tick();

  assert.equal(f.stage(), "review", "a repeated task poll cannot complete the merge");
  assert.equal(f.needs("merge_conflict").length, 1);
  assert.match(f.needs("merge_conflict")[0]!.reason, /pull request #1.*without confirmation/);
  assert.equal(db.one(f.conn, "SELECT * FROM merge_observation"), undefined);

  f.github.heads.set(1, H2);
  f.github.confirm(f.github.candidate(1));
  f.github.readable.add(1);
  await f.tick();
  assert.equal(f.stage(), "done", "exact inspection still reconciles the card after approval is revoked");
  assert.equal(f.needs("merge_conflict").length, 1);
  assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, 0);
  assert.equal(readNow(f.conn, readBoardRows(f.conn), { timezone: "UTC", dayStart: 0, runtimes: [] }).policy.merge, "owner");
  assert.equal(f.github.calls.length, 0);
  assert.deepEqual(f.errors, []);
});

test("M4 a conflicting external merge holds dependents until the owner acknowledges it", async (t) => {
  const f = setup(t, { file: true });
  const { project_id } = db.getCard(f.conn, 1)!;
  const dependent = db.insertCard(f.conn, { project_id, source_key: "2", title: "Dependent task",
    url: "https://github.com/example/tasks/issues/2" }, f.clock.now(), "test");
  db.addCardToBatch(f.conn, { batch_id: db.getOpenMembership(f.conn, 1)!.batch_id, card_id: dependent, position: 2 }, f.clock.now());
  db.addDependency(f.conn, dependent, 1, f.clock.now());
  const worker = db.insertHost(f.conn, { name: "worker" }, f.clock.now(), null);
  db.addSlot(f.conn, worker, "worker", f.clock.now(), null);
  f.github.reply = "absent";
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  const external = { ...f.github.candidate(1), candidate_sha: B2 };
  f.github.confirm(external);
  f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "merged", head_sha: H1 });
  assert.equal(f.stage(), "merge");
  await f.tick();
  await f.tick();
  assert.equal(f.stage(), "done");
  assert.equal(f.github.calls.length, 1);
  assert.equal(f.needs("merge_conflict").length, 1);
  assert.deepEqual({ ...db.one<{ gated: number; candidate_sha: string }>(f.conn, "SELECT gated, candidate_sha FROM merge_observation") }, { gated: 0, candidate_sha: B2 });

  await f.restart();
  const board = readNow(f.conn, readBoardRows(f.conn), { timezone: "UTC", dayStart: 0, runtimes: [] });
  assert.equal(db.listCardRuns(f.conn, dependent).length, 0, "the dependent stays held after observing the merge");
  const follower = board.cards.find(({ id }) => id === dependent)!;
  assert.equal(follower.waiting.reason, "dependency_open");
  assert.equal(follower.detail.dependencies[0]?.done, false);
  const [entry] = personalizeSnapshot(board, "operator").needs.filter(({ kind }) => kind === "merge_conflict");
  assert.deepEqual(entry?.options.map(({ id, enabled }) => [id, enabled]), [["acknowledge", true]]);

  f.decide("merge_conflict", "acknowledge");
  await drain();
  assert.equal(db.getOpenRun(f.conn, dependent)?.state, "running");
  assert.equal(f.needs("merge_conflict").length, 0);
  assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, 0);
  assert.deepEqual(f.errors, []);
});

test("M5 candidate and confirmation waits have visible deadlines and one actionable entry each", async (t) => {
  const f = setup(t, { file: true });
  f.github.unmergeable.add(1);
  f.approve(1);
  await f.start();
  const board = () => readNow(f.conn, readBoardRows(f.conn), { timezone: "UTC", dayStart: 0, runtimes: [] });
  assert.equal(board().cards[0]!.waiting.deadlineAt, f.clock.now() + 50);
  await f.restart(50);
  assert.equal(f.needs("merge_wait").length, 1);
  assert.equal(f.needs("merge_wait")[0]!.recommended_action, "check_merge");
  assert.equal(f.github.calls.length, 0);
  f.github.unmergeable.clear();
  f.github.reply = "pending";
  await f.tick();
  assert.equal(f.needs("merge_wait").length, 0);
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  await f.restart(60);
  assert.equal(f.needs("merge_wait").length, 1);
  await f.tick(100);
  assert.equal(f.needs("merge_wait").length, 1);
  assert.equal(f.github.calls.length, 1);
  f.github.confirm(f.github.calls[0]!.candidate);
  await f.tick();
  assert.equal(f.needs("merge_wait").length, 0);
  assert.equal(f.stage(), "done");
  assert.deepEqual(f.errors, []);
});

test("the board reports the admission policy for new approvals and reflects lane ownership", async (t) => {
  for (const { name, withPorts, approvedBy, stage, subtitle } of [
    { name: "before the first core approval", withPorts: true, approvedBy: null,
      stage: "review", subtitle: "full gate and GitHub merge" },
    { name: "core-managed card without ports", withPorts: false, approvedBy: "core",
      stage: "gate", subtitle: "waiting on the merge pipeline" },
    { name: "owner-managed card without ports", withPorts: false, approvedBy: "owner",
      stage: "merge", subtitle: "waiting for you to merge" },
    { name: "owner-managed card after ports become available", withPorts: true, approvedBy: "owner",
      stage: "merge", subtitle: "waiting on the merge pipeline" },
  ] as const) {
    await t.test(name, async (t) => {
      const f = setup(t);
      if (approvedBy === "owner") await f.restart(0, false);
      if (approvedBy !== null) {
        f.approve(1);
        await f.start();
        await f.loop.stop();
      }
      const operator = session(f.conn, "test-operator", "operator", f.clock.now());
      const app = createApp(f.conn, { origins: [ORIGIN], now: f.clock.now, engine: f.engineOptions(withPorts) });
      try {
        await app.start();
        await drain();
        const response = await dispatch(app.handler, "/api/now", operator);
        assert.equal(response.statusCode, 200);
        const snapshot = response.json<NowSnapshot>();
        assert.equal(snapshot.cards[0]?.stage, stage);
        assert.deepEqual({ gate: snapshot.policy.gate, merge: snapshot.policy.merge },
          withPorts ? { gate: "core", merge: "core" } : { gate: "off", merge: "owner" });
        assert.equal(snapshot.lanes.find(({ lane }) => lane === "gate_merge")?.subtitle, subtitle);
      } finally {
        await app.close();
      }
    });
  }
});

test("M5 startup without admission ports shows the outstanding merge in Needs you", async (t) => {
  const f = setup(t, { file: true });
  f.github.reply = "pending";
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  assert.equal(f.github.calls.length, 1);
  assert.equal(f.needs("merge_wait").length, 0);

  const lookups = f.github.lookups.length;
  await f.restart(0, false);
  const needs = f.needs("merge_wait");
  assert.equal(needs.length, 1);
  assert.equal(needs[0]!.card_id, 1);
  assert.match(needs[0]!.reason, /admission ports are unavailable/);
  await f.tick(50);
  await f.restart(0, false);
  assert.equal(f.needs("merge_wait")[0]?.id, needs[0]!.id);
  assert.equal(f.github.lookups.length, lookups);
  assert.equal(f.stage(), "merge");

  f.github.confirm(f.github.calls[0]!.candidate);
  await f.restart();
  assert.equal(f.stage(), "done");
  assert.equal(f.needs("merge_wait").length, 0);
  assert.equal(f.github.calls.length, 1);
  assert.deepEqual(f.errors, []);
});

test("M5 Check merge keeps its new deadline when the process stops before the next tick", async (t) => {
  const f = setup(t, { file: true });
  f.github.reply = "pending";
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  await f.tick(50);
  const first = f.needs("merge_wait")[0];
  assert.ok(first);

  f.decide("merge_wait", "check_merge");
  await f.restart(51);
  const reopened = f.needs("merge_wait");
  assert.equal(reopened.length, 1);
  assert.notEqual(reopened[0]!.id, first.id);
  assert.equal(reopened[0]!.recommended_action, "check_merge");
  await f.tick(50);
  assert.equal(f.needs("merge_wait").length, 1);
  assert.equal(f.github.calls.length, 1);
  assert.deepEqual(f.errors, []);
});

test("M5 an expired confirmation stays actionable after a head change until the intent settles", async (t) => {
  const f = setup(t, { file: true });
  f.github.reply = "absent";
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  await f.tick(50);
  assert.equal(f.needs("merge_wait").length, 1);
  f.github.heads.set(1, H2);
  f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "open", head_sha: H2 });
  assert.equal(f.needs("merge_wait").length, 1);
  await f.restart();
  assert.equal(f.stage(), "review");
  assert.equal(f.needs("merge_wait").length, 1);
  assert.equal(f.needs("merge_wait")[0]!.recommended_action, "check_merge");

  f.decide("merge_wait", "check_merge");
  await drain();
  await f.tick(50);
  assert.equal(f.needs("merge_wait").length, 1);
  f.github.lookupReply = "absent";
  await f.tick();
  assert.equal(f.needs("merge_wait").length, 0);
  assert.equal(f.stage(), "review");
  assert.equal(f.github.calls.length, 1);
  assert.deepEqual(f.errors, []);
});

test("M5 the board keeps the same outstanding merge alert when the owner continues with a replacement PR", async (t) => {
  const f = setup(t);
  f.github.reply = "pending";
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  assert.equal(f.github.calls.length, 1);
  await f.tick(50);
  const [mergeWait] = f.needs("merge_wait");
  assert.ok(mergeWait);
  f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "closed", head_sha: H1 });
  const [closed] = f.needs("pr_closed");
  assert.ok(closed);

  await f.loop.stop();
  const operator = session(f.conn, "test-operator", "operator", f.clock.now());
  const app = createApp(f.conn, { origins: [ORIGIN], now: f.clock.now, engine: f.engineOptions() });
  try {
    await app.start();
    const response = await dispatch(app.handler, `/api/needs/${closed.id}/decide`, {
      ...operator, method: "POST", body: { optionId: "continue_new_pr", pullRequest: { number: 1, headSha: H1 } },
    });
    assert.equal(response.statusCode, 202, response.chunks.join(""));
    assert.equal(db.getCard(f.conn, 1)?.pr_number, null);
    await f.tick();
    assert.deepEqual(f.needs("merge_wait").map((need) => need.id), [mergeWait.id]);
    assert.equal(f.github.calls.length, 1);
    assert.deepEqual(f.errors, []);
  } finally {
    await app.close();
  }
});

test("M5 an unfinished front card without progress gets one deadline and blocks the follower visibly", async (t) => {
  const f = setup(t, { cards: 2 });
  updateCardTaskPullRequest(f.conn, 1, null);
  f.approve(2);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick(50);
  assert.equal(f.needs("train_stalled").length, 1);
  assert.equal(f.needs("train_stalled")[0]!.card_id, 1);
  const now = readNow(f.conn, readBoardRows(f.conn), { timezone: "UTC", dayStart: 0, runtimes: [] });
  assert.match(now.cards.find((card) => card.id === 2)!.waiting.text, /#1/);
  await f.restart(100);
  assert.equal(f.needs("train_stalled").length, 1);
  assert.equal(f.intentCount(), 0);
  assert.deepEqual(f.errors, []);
});

test("a train detects prerequisite cycles through a later gate or merge", async (t) => {
  const interval = 10 * 60_000;
  for (const [cards, finalStage] of [[2, "gate"], [2, "merge"], [3, "merge"], [4, "merge"]] as const) {
    await t.test(`${cards} cards ending at ${finalStage}`, async (t) => {
      const f = setup(t, { cards, file: true, waitTimeoutMs: interval });
      f.github.heads.set(cards, db.getCard(f.conn, cards)!.head_sha!);
      f.github.readable.add(cards);
      for (let id = 1; id < cards; id++) {
        db.setCardStage(f.conn, id, { stage: "up_next", waiting_on: "dependency", at: f.clock.now(), actor: "test" });
        db.addDependency(f.conn, id, id + 1, f.clock.now());
      }
      if (finalStage === "gate") f.github.readable.delete(cards);
      f.approve(cards);
      await f.start();
      if (finalStage === "merge") {
        f.runner.pass(0);
        await drain();
      }
      assert.equal(f.stage(cards), finalStage);
      if (cards === 2) {
        // A follower's owner entry must not count as independence from the card ahead of it.
        f.loop.accept({ type: "ProcessingFailed", item: "observation", card_id: cards });
        await drain();
      }
      assert.equal(f.needs("train_stalled").length, 0);
      await f.restart(interval - 1);
      assert.equal(f.needs("train_stalled").length, 0, "the original deadline survives restart");
      for (let pass = 0; pass < 6; pass++) await f.tick(pass === 0 ? 1 : interval);

      const now = personalizeSnapshot(readNow(f.conn, readBoardRows(f.conn),
        { timezone: "UTC", dayStart: 0, runtimes: [] }), "operator");
      const trainNeeds = cards === 2 ? now.needs.filter(({ kind }) => kind === "train_stalled") : now.needs;
      assert.deepEqual(trainNeeds.map(({ kind, cardId }) => [kind, cardId]), [["train_stalled", 1]]);
      const [entry] = trainNeeds;
      assert.match(entry!.summary, /prerequisite cycle/i);
      assert.deepEqual(entry!.options.map(({ id }) => id), ["check_train", "hold", "drop"]);
      await f.restart(interval);
      assert.deepEqual(f.needs("train_stalled").map(({ id }) => id), [entry!.id]);
      assert.equal(f.intentCount(), 0);
      assert.equal(f.github.calls.length, 0);
      assert.deepEqual(f.errors, []);
    });
  }
});

test("a train follows a transitive prerequisite to the end of the chain", async (t) => {
  const interval = 10 * 60_000;
  for (const leaf of ["running", "owner decision", "unselected"] as const) {
    await t.test(leaf, async (t) => {
      const f = setup(t, { cards: 3, waitTimeoutMs: interval });
      for (const id of [1, 2]) {
        db.setCardStage(f.conn, id, { stage: "up_next", waiting_on: "dependency", at: f.clock.now(), actor: "test" });
      }
      const project = db.getCard(f.conn, 1)!.project_id;
      const prerequisite = db.insertCard(f.conn, { project_id: project, source_key: "4", title: "Task 4",
        url: "https://github.com/example/tasks/issues/4" }, f.clock.now(), "test");
      db.addDependency(f.conn, 1, 2, f.clock.now());
      db.addDependency(f.conn, 2, prerequisite, f.clock.now());
      if (leaf === "running") {
        const worker = db.insertHost(f.conn, { name: "worker" }, f.clock.now(), null);
        db.addSlot(f.conn, worker, "worker", f.clock.now(), null);
        const upstream = db.insertBatch(f.conn, { project_id: project, name: "Prerequisite" }, f.clock.now());
        db.addCardToBatch(f.conn, { batch_id: upstream, card_id: prerequisite }, f.clock.now());
        db.setBatchState(f.conn, upstream, "running", f.clock.now());
      } else if (leaf === "owner decision") {
        f.loop.accept({ type: "ProcessingFailed", item: "observation", card_id: prerequisite });
      }
      f.approve(3);
      await f.start();
      f.runner.pass(0);
      await drain();
      for (let pass = 0; pass < 6; pass++) await f.tick(interval);
      const entries = () => db.listOpenNeedsOwner(f.conn).map(({ kind, card_id }) => [kind, card_id]);
      if (leaf === "running") {
        assert.deepEqual(entries(), []);
        const run = db.getOpenRun(f.conn, prerequisite);
        assert.equal(run?.state, "running");
        await f.tick(run!.deadline_at! - f.clock.now());
        assert.deepEqual(entries(), [["run_overdue", prerequisite]]);
      } else if (leaf === "owner decision") {
        assert.deepEqual(entries(), [["processing_failed", prerequisite]]);
      } else {
        assert.deepEqual(entries(), [["train_stalled", 1]]);
      }
      assert.equal(f.github.calls.length, 0);
      assert.deepEqual(f.errors, []);
    });
  }
});

function moveToRunningBatch(f: ReturnType<typeof setup>, ...cards: number[]): number {
  const project = db.getCard(f.conn, cards[0]!)!.project_id;
  const batch = db.insertBatch(f.conn, { project_id: project, name: "Other batch" }, f.clock.now());
  for (const card of cards) {
    db.setBatchCardState(f.conn, db.getOpenMembership(f.conn, card)!.id, "removed");
    db.addCardToBatch(f.conn, { batch_id: batch, card_id: card }, f.clock.now());
  }
  db.setBatchState(f.conn, batch, "running", f.clock.now());
  return batch;
}

function unselectedTask(f: ReturnType<typeof setup>, number: number): number {
  return db.insertCard(f.conn, { project_id: db.getCard(f.conn, 1)!.project_id,
    source_key: `${number}`, title: `Task ${number}`, url: `https://github.com/example/tasks/issues/${number}` },
  f.clock.now(), "test");
}

function waitForDependency(f: ReturnType<typeof setup>, card: number, prerequisite: number): void {
  db.setCardStage(f.conn, card, { stage: "up_next", waiting_on: "dependency", at: f.clock.now(), actor: "test" });
  db.addDependency(f.conn, card, prerequisite, f.clock.now());
}

test("a shared 20,000-card prerequisite chain leaves an unrelated gate and deadline live", async (t) => {
  let prerequisiteReads = 0;
  const f = setup(t, {
    cards: 7,
    wrapConnection: (connection) => new Proxy(connection, {
      get(conn, property) {
        if (property !== "prepare") return Reflect.get(conn, property);
        return (sql: string) => {
          const statement = conn.prepare(sql);
          if (!sql.includes("AS upstream_stage")) return statement;
          return {
            all(params: db.Params) {
              prerequisiteReads++;
              return statement.all(params);
            },
          };
        };
      },
    }),
  });
  moveToRunningBatch(f, 3);
  moveToRunningBatch(f, 4, 5);
  moveToRunningBatch(f, 6, 7);
  const length = 20_000;
  db.transaction(f.conn, () => {
    let prerequisite = unselectedTask(f, 8);
    for (const front of [1, 4, 6]) waitForDependency(f, front, prerequisite);
    for (let number = 9; number <= length + 7; number++) {
      const next = unselectedTask(f, number);
      db.addDependency(f.conn, prerequisite, next, f.clock.now());
      prerequisite = next;
    }
  });
  for (const card of [2, 3, 5, 7]) f.approve(card);
  const readsPerPass: number[] = [];
  const arm = f.clock.at.bind(f.clock);
  t.mock.method(f.clock, "at", (at: number, wake: () => void) => {
    // The coordinator arms its next wake after each pass, including passes without a traversal.
    if (prerequisiteReads > 0) readsPerPass.push(prerequisiteReads);
    prerequisiteReads = 0;
    return arm(at, wake);
  });

  await f.start();
  await f.tick(50);
  assert.deepEqual(f.needs("train_stalled").map(({ card_id }) => card_id), [1, 4, 6]);
  const unrelatedGate = f.attempts(3)[0]!;
  assert.equal(unrelatedGate.state, "running");
  await f.tick(unrelatedGate.deadline_at - f.clock.now());
  assert.deepEqual(f.needs("gate_failed").map(({ card_id }) => card_id), [2, 3]);
  assert.ok(readsPerPass.length > 0);
  for (const reads of readsPerPass) {
    assert.equal(reads, length, "the train fronts share one read of each prerequisite in a coordinator pass");
  }
  assert.deepEqual(f.errors, []);
});

test("a train evaluation error leaves the other batch's gate and deadline live", async (t) => {
  const f = setup(t, { cards: 3 });
  moveToRunningBatch(f, 3);
  const blockedBatch = db.getOpenMembership(f.conn, 1)!.batch_id;
  waitForDependency(f, 1, unselectedTask(f, 4));
  f.approve(2);
  f.approve(3);
  f.conn.exec(`CREATE TEMP TRIGGER fail_train_wait BEFORE INSERT ON core_wait
    WHEN NEW.card_id = 1 AND NEW.cause LIKE 'train:%'
    BEGIN SELECT RAISE(ABORT, 'train evaluation failed'); END`);
  f.loop.start();
  await drain();
  assert.deepEqual(f.needs("processing_failed").map(({ batch_id }) => batch_id), [blockedBatch]);
  const unrelatedGate = f.attempts(3)[0]!;
  assert.equal(unrelatedGate.state, "running");
  await f.tick(unrelatedGate.deadline_at - f.clock.now());
  assert.ok(f.needs("gate_failed").some(({ card_id }) => card_id === 3));
  assert.deepEqual(f.needs("processing_failed").map(({ batch_id }) => batch_id), [blockedBatch]);
  assert.ok(f.errors.some((error) => error instanceof Error && /train evaluation failed/.test(error.message)));
});

test("a train shares a live gate deadline through a prerequisite in another batch", async (t) => {
  const f = setup(t, { cards: 4 });
  moveToRunningBatch(f, 3);
  moveToRunningBatch(f, 4);
  waitForDependency(f, 1, 3);
  waitForDependency(f, 3, 4);
  f.github.heads.set(4, H1);
  f.github.readable.add(4);
  f.approve(2);
  f.approve(4);
  await f.start();
  const gate = f.attempts(4)[0]!;
  await f.tick(50);
  assert.equal(f.attempts(4)[0]!.state, "running");
  assert.ok(f.clock.now() < gate.deadline_at);
  assert.deepEqual(f.needs("train_stalled"), []);
  await f.tick(gate.deadline_at - f.clock.now());
  assert.ok(f.needs("gate_failed").some(({ card_id }) => card_id === 4));
  assert.deepEqual(f.needs("train_stalled"), []);
});

test("a train follows a merging prerequisite's deadline without flapping train_stalled or notifying", async (t) => {
  const alerts: Alert[] = [];
  const notifier: Notifier = {
    async send(alert) { alerts.push(alert); return { state: "sent", value: undefined }; },
    async lookup() { return { state: "not_found" }; },
  };
  const f = setup(t, { cards: 3, notifier });
  moveToRunningBatch(f, 3);
  waitForDependency(f, 1, 3);
  f.github.reply = "pending";
  f.approve(2);
  f.approve(3);
  await f.start();
  await f.tick(10);
  const job = (cardId: number) => f.runner.jobs.findIndex(({ attempt }) => attempt.card_id === cardId);
  f.runner.pass(job(2));
  f.runner.pass(job(3));
  await drain();
  await f.tick(10);
  const mergeWait = db.one<{ cause: string; deadline_at: number }>(f.conn,
    "SELECT cause, deadline_at FROM core_wait WHERE card_id = 3")!;
  assert.equal(mergeWait.cause, "merge");
  assert.equal(f.intentCount(), 1);
  // Advance past when a front wait starting at the gate pass (1010 + 50 = 1060) would expire,
  // while the prerequisite's own merge deadline (1020 + 50 = 1070) is still open.
  await f.tick(mergeWait.deadline_at - f.clock.now() - 10);
  assert.ok(f.clock.now() < mergeWait.deadline_at);
  assert.deepEqual(f.needs("train_stalled"), []);
  assert.deepEqual(f.needs("merge_wait"), []);
  assert.deepEqual(alerts, []);
  // Once the prerequisite's own merge deadline passes without progress, its own entry opens.
  await f.tick(mergeWait.deadline_at - f.clock.now());
  assert.deepEqual(f.needs("merge_wait").map(({ card_id }) => card_id), [3]);
  assert.deepEqual(f.needs("train_stalled"), []);
  assert.equal(db.all(f.conn, "SELECT id FROM needs_owner WHERE kind = 'train_stalled'").length, 0);
  assert.deepEqual(alerts.map(({ kind, card_id }) => [kind, card_id]), [["merge_wait", 3]]);
  await f.tick(50);
  assert.equal(db.all(f.conn, "SELECT id FROM needs_owner WHERE kind = 'train_stalled'").length, 0);
  assert.deepEqual(alerts.map(({ kind, card_id }) => [kind, card_id]), [["merge_wait", 3]]);
  assert.deepEqual(f.errors, []);
});

test("a train follows a prerequisite's candidate preparation deadline without flapping", async (t) => {
  for (const mode of ["unmergeable", "slow_inspect"] as const) {
    await t.test(mode, async (t) => {
      const alerts: Alert[] = [];
      const notifier: Notifier = {
        async send(alert) { alerts.push(alert); return { state: "sent", value: undefined }; },
        async lookup() { return { state: "not_found" }; },
      };
      const f = setup(t, { cards: 3, notifier });
      moveToRunningBatch(f, 3);
      waitForDependency(f, 1, 3);
      if (mode === "unmergeable") {
        f.github.unmergeable.add(3);
        f.approve(2);
        f.approve(3);
        await f.start();
      } else {
        const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
        db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
        const inspect = f.github.inspect;
        f.github.inspect = (repo, pr, signal, observeHead) => pr === 3
          ? new Promise((resolve) => { signal.addEventListener("abort", () => resolve({ state: "unavailable" }), { once: true }); })
          : inspect(repo, pr, signal, observeHead);
        f.approve(2);
        await f.start();
        await f.tick(10);
        // Card 3's review approves after startup while its GitHub inspect stays in flight.
        const { launch_key } = db.getOpenRun(f.conn, 3)!;
        assert.equal(f.loop.accept({ type: "RunReported", card_id: 3, launch_key,
          result: { verdict: "approve", reviewed_sha: H1, findings: [] } }).reason, "applied");
        await drain();
      }
      const candidateWait = db.one<{ cause: string; deadline_at: number }>(f.conn,
        "SELECT cause, deadline_at FROM core_wait WHERE card_id = 3")!;
      assert.equal(candidateWait.cause, "candidate");
      assert.equal(db.one<{ deadline_at: number | null }>(f.conn,
        "SELECT deadline_at FROM core_wait WHERE card_id = 1")?.deadline_at ?? null, null);
      if (mode === "unmergeable") {
        await f.tick(candidateWait.deadline_at - f.clock.now() - 1);
        assert.deepEqual(f.needs("train_stalled"), []);
        assert.deepEqual(f.needs("merge_wait"), []);
        assert.deepEqual(alerts, []);
        await f.tick(1);
      } else {
        // Wake directly at the prerequisite's deadline without an intermediate pass.
        await f.tick(candidateWait.deadline_at - f.clock.now());
      }
      assert.deepEqual(f.needs("merge_wait").map(({ card_id }) => card_id), [3]);
      assert.deepEqual(f.needs("train_stalled"), []);
      assert.equal(db.all(f.conn, "SELECT id FROM needs_owner WHERE kind = 'train_stalled'").length, 0);
      assert.deepEqual(alerts.map(({ kind, card_id }) => [kind, card_id]), [["merge_wait", 3]]);
      assert.deepEqual(f.errors, []);
    });
  }
});

test("expired prerequisite core waits, train waits, and overdue runs do not count as train progress", async (t) => {
  await t.test("overdue open run", (t) => {
    const f = setup(t, { cards: 3 });
    moveToRunningBatch(f, 3);
    waitForDependency(f, 1, 3);
    f.approve(2);
    db.run(f.conn, `INSERT INTO run
      (card_id, kind, attempt, launch_key, state, started_at, deadline_at, created_at)
      VALUES (3, 'work', 1, 'work-3-1', 'running', 1000, 1500, 1000)`);
    const { views } = buildSchedule(f.conn);
    assert.equal(trainPrerequisiteProgress(f.conn, views, 1_499)(1), "progress");
    assert.equal(trainPrerequisiteProgress(f.conn, views, 1_500)(1), "waiting");
    assert.equal(trainPrerequisiteProgress(f.conn, views, 1_501)(1), "waiting");
  });

  for (const cause of ["candidate", "merge", "train:dependency open"] as const) {
    await t.test(`core_wait ${cause}`, (t) => {
      const f = setup(t, { cards: 3 });
      moveToRunningBatch(f, 3);
      waitForDependency(f, 1, 3);
      f.approve(2);
      db.run(f.conn, `INSERT INTO core_wait (card_id, cause, deadline_at, timeout_ms)
        VALUES (3, :cause, 1500, 50)`, { cause });
      const { views } = buildSchedule(f.conn);
      assert.equal(trainPrerequisiteProgress(f.conn, views, 1_499)(1), cause.startsWith("train:") ? "waiting" : "progress");
      assert.equal(trainPrerequisiteProgress(f.conn, views, 1_500)(1), "waiting");
      assert.equal(trainPrerequisiteProgress(f.conn, views, 1_501)(1), "waiting");
    });
  }
});

test("a held prerequisite with its own dependency supplies the train's owner action", async (t) => {
  const f = setup(t, { cards: 3 });
  waitForDependency(f, 1, 2);
  waitForDependency(f, 2, unselectedTask(f, 4));
  db.setCardHold(f.conn, 2, { hold: "blocked", owner_held: 1, reason: "held by the owner", at: f.clock.now(), actor: "test" });
  f.approve(3);
  await f.start();
  await f.tick(50);
  const now = personalizeSnapshot(readNow(f.conn, readBoardRows(f.conn),
    { timezone: "UTC", dayStart: 0, runtimes: [] }), "operator");
  assert.deepEqual(now.needs.map(({ kind, cardId }) => [kind, cardId]), [["wait_overdue", 2]]);
  assert.ok(now.needs[0]!.options.some(({ id }) => id === "release_hold"));
  assert.deepEqual(f.errors, []);
});

test("breaking a train cycle refreshes the existing entry when a prerequisite remains", async (t) => {
  const f = setup(t, { cards: 2 });
  waitForDependency(f, 1, 2);
  db.addDependency(f.conn, 1, unselectedTask(f, 3), f.clock.now());
  f.approve(2);
  await f.start();
  await f.tick(50);
  const original = f.needs("train_stalled")[0]!;
  assert.match(original.reason, /prerequisite cycle/i);
  const wait = () => db.one<{ cause: string; deadline_at: number }>(f.conn,
    "SELECT cause, deadline_at FROM core_wait WHERE card_id = 1")!;
  const deadline = wait().deadline_at;
  // Exercise stale action metadata on the same entry.
  db.run(f.conn, `UPDATE needs_owner SET options = '["hold"]', recommended_action = 'hold' WHERE id = :id`,
    { id: original.id });
  db.waiveDependency(f.conn, 1, 2, f.clock.now());
  await f.tick();
  assert.deepEqual({ ...wait() }, { cause: "train:dependency open", deadline_at: deadline });
  const [entry] = f.needs("train_stalled");
  assert.equal(entry!.id, original.id);
  assert.equal(entry!.opened_at, original.opened_at);
  assert.equal(entry!.acknowledged_at, original.acknowledged_at);
  assert.equal(entry!.reason, "This card blocks the merge train while it waits on dependency open.");
  assert.deepEqual(JSON.parse(entry!.options!), ["check_train", "hold", "drop"]);
  assert.equal(entry!.recommended_action, "check_train");
  assert.deepEqual(f.errors, []);
});

test("M5 ordinary scheduling waits do not stall a merge train", async (t) => {
  for (const reason of ["held", "no_free_slot", "batch_limit"] as const) {
    await t.test(reason, async (t) => {
      const f = setup(t, { cards: 3, parallelLimit: reason === "batch_limit" ? 1 : 2 });
      const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
      db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
      db.setCardHold(f.conn, 1, { hold: "blocked", owner_held: 1, reason: "held by the owner", at: f.clock.now(), actor: "test" });
      f.approve(3);
      await f.start();
      assert.equal(db.listCardRuns(f.conn, 2)[0]!.state, "running");
      if (reason !== "held") {
        assert.equal(f.loop.accept({ type: "ReleaseHold", card_id: 1, user_id: f.user }).reason, "applied");
      }
      await drain();
      const now = readNow(f.conn, readBoardRows(f.conn), { timezone: "UTC", dayStart: 0, runtimes: [] });
      assert.equal(now.cards.find((card) => card.id === 1)!.waiting.reason, reason);
      await f.tick(50);
      assert.equal(f.needs("train_stalled").length, 0);
      assert.equal(f.needs("batch_stuck").length, 0);
      assert.deepEqual(f.errors, []);
    });
  }
});

test("M5 a stuck batch without gate or merge work retains its batch alert", async (t) => {
  const f = setup(t);
  updateCardTaskPullRequest(f.conn, 1, null);
  await f.start();
  assert.equal(f.needs("batch_stuck").length, 1);
  await f.tick(50);
  assert.equal(f.needs("train_stalled").length, 0);
  assert.deepEqual(f.errors, []);
});

test("M5 a dropped card with an open merge intent still surfaces and settles", async (t) => {
  for (const outcome of ["unconfirmed", "gated", "external"] as const) {
    await t.test(outcome, async (t) => {
      const f = setup(t, { cards: 2 });
      f.github.reply = "pending";
      f.approve(1);
      f.approve(2);
      await f.start();
      f.runner.pass(0);
      f.runner.pass(1);
      await drain();
      await f.tick();
      await f.tick();
      const candidate = f.github.calls[0]!.candidate;
      f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "closed", head_sha: H1 });
      f.decide("pr_closed", "drop");
      assert.equal(f.stage(), "dropped");

      if (outcome === "unconfirmed") {
        await f.tick(50);
        const now = readNow(f.conn, readBoardRows(f.conn), { timezone: "UTC", dayStart: 0, runtimes: [] });
        const follower = now.cards.find((card) => card.id === 2)!;
        assert.equal(follower.waiting.reason, "merge_train");
        assert.match(follower.waiting.text, /#1/);
        assert.equal(now.needs.filter((need) => need.kind === "merge_wait").length, 1);
        assert.equal(f.needs("merge_wait")[0]!.recommended_action, "check_merge");
        f.decide("merge_wait", "check_merge");
        await f.tick();
        assert.equal(f.stage(), "dropped");
        assert.equal(f.github.calls.length, 1);
      } else {
        f.github.confirm(outcome === "gated" ? candidate : { ...candidate, candidate_sha: B2 });
        await f.tick();
        assert.equal(f.stage(), "done");
        assert.equal(f.needs("merge_wait").length, 0);
        assert.equal(f.needs("merge_conflict").length, outcome === "external" ? 1 : 0);
        assert.equal(f.github.calls.length, 1);
        assert.equal(f.runner.jobs.at(-1)!.attempt.pr_number, 2);
        assert.notEqual(f.runner.jobs.at(-1)!.attempt.base_sha, B1);
      }
      assert.deepEqual(f.errors, []);
    });
  }
});

test("M5 a confirmed merge resolves a dependent's dropped-dependency alert when eligible", async (t) => {
  for (const outcome of ["gated", "external"] as const) {
    await t.test(outcome, async (t) => {
      const f = setup(t);
      const dependent = db.insertCard(f.conn, { project_id: db.getCard(f.conn, 1)!.project_id,
        source_key: "2", title: "Dependent task", url: "https://github.com/example/tasks/issues/2" }, f.clock.now(), "test");
      db.addDependency(f.conn, dependent, 1, f.clock.now());
      f.github.reply = "pending";
      f.approve(1);
      await f.start();
      f.runner.pass(0);
      await drain();
      await f.tick();
      await f.tick();

      f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "closed", head_sha: H1 });
      f.decide("pr_closed", "drop");
      assert.equal(f.stage(), "dropped");
      assert.equal(f.needs("blocked")[0]?.card_id, dependent);
      assert.equal(db.getCard(f.conn, dependent)!.hold, "owner");

      const candidate = f.github.calls[0]!.candidate;
      f.github.confirm(outcome === "gated" ? candidate : { ...candidate, candidate_sha: B2 });
      await f.tick();
      assert.equal(f.stage(), "done");
      if (outcome === "external") {
        assert.equal(f.needs("blocked")[0]?.card_id, dependent);
        const [need] = f.needs("merge_conflict");
        assert.ok(need);
        db.transaction(f.conn, () => decide(f.conn, need.id, { optionId: "acknowledge" }, f.user, f.clock.now(), f.loop.policyFor));
      }
      assert.equal(f.needs("blocked").length, 0);
      assert.equal(db.getCard(f.conn, dependent)!.hold, "none");
      assert.deepEqual(f.errors, []);
    });
  }
});

test("M3 a process stops during an accepted send, then reconciles the sending outbox row", async (t) => {
  const f = setup(t, { file: true });
  const deliver = f.github.merge;
  f.github.merge = async (...args) => {
    await deliver(...args);
    return await new Promise(() => {});
  };
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  assert.equal(f.github.accepted.size, 1);
  assert.equal(db.listOutboxInState(f.conn, "sending").filter((row) => row.kind === "merge").length, 1);
  await f.restart();
  assert.equal(f.stage(), "done");
  assert.equal(f.github.calls.length, 1);
  assert.equal(f.github.lookups.length, 1);
  assert.deepEqual(f.errors, []);
});

test("SQLite refuses a merge delivery that has no recorded eligible intent", async (t) => {
  const f = setup(t);
  const id = db.enqueueOutbox(f.conn, { kind: "merge", dedupe_key: "unsupported", card_id: 1, payload: null }, f.clock.now());
  assert.throws(() => db.moveOutbox(f.conn, id!, "pending", "sending"), /current eligible intent/);
  assert.equal(db.getOutbox(f.conn, id!)?.state, "pending");
});

test("M5 reports candidate inspection stalled after a gate passes but before an intent exists", async (t) => {
  const f = setup(t);
  f.approve(1);
  await f.start();
  f.github.readable.clear();
  f.runner.pass(0);
  await drain();
  await f.tick(50);
  assert.equal(f.intentCount(), 0);
  assert.equal(f.needs("merge_wait").length, 1);
  assert.equal(f.github.calls.length, 0);
  f.github.readable.add(1);
  await f.tick();
  await f.tick();
  assert.equal(f.github.calls.length, 1);
  assert.equal(f.stage(), "done");
  assert.deepEqual(f.errors, []);
});

test("M4 settling a superseded request clears its wait without approving the new head", async (t) => {
  const f = setup(t);
  f.github.reply = "absent";
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await drain();
  await f.tick();
  await f.tick();
  f.github.heads.set(1, H2);
  f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "open", head_sha: H2 });
  await f.tick(50);
  assert.equal(f.needs("merge_wait").length, 1);
  f.github.lookupReply = "absent";
  await f.tick();
  assert.equal(f.needs("merge_wait").length, 0);
  assert.equal(f.stage(), "review");
  assert.equal(f.github.calls.length, 1);
  assert.deepEqual(f.errors, []);
});

test("M5 each blocked merge train offers an owner action again if a check cannot advance it", async (t) => {
  async function passAndSend(f: ReturnType<typeof setup>, index = 0) {
    f.runner.pass(index);
    await drain();
    await f.tick();
    await f.tick();
  }

  for (const withPorts of [true, false]) {
    await t.test(withPorts ? "outstanding intent" : "outstanding intent without admission ports", async (t) => {
      const f = setup(t, { file: true });
      f.github.reply = "pending";
      f.approve(1);
      await f.start();
      await passAndSend(f);
      if (!withPorts) await f.restart(0, false);
      else await f.tick(50);

      await recheck(f, "merge_wait", "check_merge", () => f.tick(50));
      await recheck(f, "merge_wait", "check_merge", () => f.tick(50));
      assert.equal(f.stage(), "merge");
      assert.equal(f.github.calls.length, 1);
      f.github.confirm(f.github.calls[0]!.candidate);
      await f.restart();
      assert.equal(f.stage(), "done");
      assert.equal(f.needs("merge_wait").length, 0);
      assert.deepEqual(f.errors, []);
    });

    await t.test(withPorts ? "running gate" : "running gate without gate runner", async (t) => {
      const f = setup(t, { file: true });
      f.approve(1);
      await f.start();
      assert.equal(f.attempts()[0]!.state, "running");
      await f.restart(0, withPorts);
      await f.tick(90);
      assert.equal(f.attempts()[0]!.state, "failed");

      await recheck(f, "gate_failed", "retry_gate", async () => {
        await drain();
        await f.tick();
        await f.tick(withPorts ? 90 : 10 * 60_000);
      });
      assert.equal(f.github.calls.length, 0);
      assert.deepEqual(f.errors, []);
    });
  }

  for (const replacement of [false, true]) {
    await t.test(replacement ? "replacement PR approved without admission ports" : "fresh head approved after restart without admission ports", async (t) => {
      const f = setup(t, { file: true, runtime: new FakeAgentRuntime() });
      const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
      db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
      f.approve(1);
      await f.start();
      const pr = replacement ? 3 : 1;
      if (replacement) {
        f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "closed", head_sha: H1 });
        f.decide("pr_closed", "continue_new_pr");
      }
      f.github.heads.set(pr, H2);
      f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: pr, state: "open", head_sha: H2 });
      await drain();
      const review = db.getOpenRun(f.conn, 1);
      assert.ok(review);
      assert.equal(review.state, "running");
      assert.equal(review.base_sha, H2);
      assert.equal(review.review_pr_number, pr);
      const { launch_key } = review;
      await f.restart(0, false);

      assert.equal(f.loop.accept({ type: "RunReported", card_id: 1, launch_key,
        result: { verdict: "approve", reviewed_sha: H2, findings: [] } }).reason, "applied");
      assert.equal(f.needs("ready_to_merge").length, 0, "core-managed approval never offers manual merge");
      assert.equal(f.stage(), "gate");
      await drain();
      await f.tick(10 * 60_000);
      assert.match(f.needs("gate_failed")[0]!.reason, /runner is unavailable/);
      await recheck(f, "gate_failed", "retry_gate", async () => {
        await drain();
        await f.tick(10 * 60_000);
      });
      assert.equal(f.github.calls.length, 0);

      await f.restart();
      assert.equal(f.needs("ready_to_merge").length, 0);
      assert.equal(f.needs("gate_failed").length, 0, "restored ports clear the unavailable-runner wait");
      await drain();
      await f.tick();
      assert.equal(f.runner.jobs[1]?.attempt.head_sha, H2);
      assert.equal(f.runner.jobs[1]?.attempt.pr_number, pr);
      const candidate = f.github.candidate(pr);
      await passAndSend(f, 1);
      assert.equal(f.stage(), "done");
      assert.deepEqual(f.github.calls.map((call) => call.candidate), [candidate]);
      assert.deepEqual(f.errors, []);
    });
  }

  for (const { name, slowReview, replacePull, boardDecision } of [
    { name: "transport failures exhaust the automatic merge attempt budget" },
    { name: "Check again while a fresh review outlasts the settled merge deadline", slowReview: true },
    { name: "a replacement PR gets a fresh transport budget", replacePull: true },
    { name: "the board starts a fresh review after the transport budget is exhausted", boardDecision: true },
  ]) {
    await t.test(name, async (t) => {
      const f = setup(t, { file: true });
      const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
      db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
      f.github.reply = "absent";
      f.github.lookupReply = "absent";
      const deliver = f.github.merge;
      f.github.merge = async (...args) => {
        await deliver(...args);
        throw new Error("Transport failed");
      };

      f.approve(1);
      await f.start();
      for (const index of [0, 1, 2]) {
        if (index > 0) {
          await approveFreshReview(f);
          await f.tick();
        }
        if (index === 2) f.github.lookupReply = "open";
        await passAndSend(f, index);
        if (index === 2) {
          await f.restart();
          f.github.lookupReply = "absent";
        }
        await f.tick();
        assert.equal(f.stage(), "review");
        assert.equal(f.github.calls.length, index + 1);
      }
      await f.tick(200);
      assert.equal(db.getOpenRun(f.conn, 1), undefined, "automatic reviews stop with the exhausted budget");
      assert.deepEqual(action(f, "merge_wait").options.map(({ id }) => id), ["check_merge", "hold", "drop"]);

      if (boardDecision) {
        await f.loop.stop();
        const operator = session(f.conn, "test-operator", "operator", f.clock.now());
        const app = createApp(f.conn, { origins: [ORIGIN], now: f.clock.now, engine: f.engineOptions() });
        try {
          await app.start();
          await drain();
          const need = action(f, "merge_wait");
          assert.equal((await dispatch(app.handler, `/api/needs/${need.id}/decide`, {
            ...operator, method: "POST", body: { optionId: "check_merge" },
          })).statusCode, 202);
          await drain();
          assert.equal(f.needs("merge_wait").length, 0, "the board decision clears the exhausted retry alert");
          const review = db.getOpenRun(f.conn, 1);
          assert.ok(review?.kind === "review" && review.state === "running", "the command wakes the loop to start a fresh review");
          assert.equal(review.base_sha, H1);
          assert.equal(f.runner.jobs.length, 3, "only the fresh approval can start another gate");
          assert.equal(f.github.calls.length, 3);
          app.write(() => db.writeRunReport(f.conn, review.id, randomUUID(), Buffer.alloc(32),
            { verdict: "approve", reviewed_sha: H1, findings: [] }, false));
          await drain();
          await f.tick();
          assert.equal(f.runner.jobs[3]?.attempt.head_sha, H1);
          assert.equal(f.github.calls.length, 3, "the new gate must pass before another send");
          await passAndSend(f, 3);
          assert.equal(f.github.calls.length, 4);
          assert.deepEqual(f.errors, []);
        } finally {
          await app.close();
        }
        return;
      }

      if (replacePull) {
        f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "closed", head_sha: H1 });
        f.decide("pr_closed", "continue_new_pr");
        f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 3, state: "open", head_sha: H1 });
        await drain();
        assert.equal(f.needs("merge_wait").length, 0, "the spent budget belongs to the old PR");
        await approveFreshReview(f);
        await f.tick();
        await passAndSend(f, 3);
        await f.tick();
        assert.equal(f.github.calls.length, 4);
        assert.deepEqual(f.github.calls[3]?.candidate, f.github.candidate(3));
        assert.equal(f.needs("merge_wait").length, 0, "one new delivery failure leaves automatic retries available");
        assert.equal(db.getOpenRun(f.conn, 1)?.state, "running");
        assert.deepEqual(f.errors, []);
        return;
      }

      await recheck(f, "merge_wait", "check_merge", async () => {
        assert.equal(db.one<{ deadline_at: number | null }>(f.conn,
          "SELECT deadline_at FROM core_wait WHERE card_id = 1")?.deadline_at, null, "Check again cannot rearm a settled wait");
        await drain();
        if (slowReview) {
          const run = db.getOpenRun(f.conn, 1);
          assert.equal(run?.state, "running");
          await f.tick(50);
          assert.equal(f.needs("merge_wait").length, 0, "settled delivery has no confirmation to wait for");

          // An older coordinator could persist the alert, then disarm its deadline when the batch paused.
          for (const deadline of [f.clock.now(), null]) {
            db.run(f.conn, "UPDATE core_wait SET deadline_at = :deadline, surfaced = :surfaced WHERE card_id = 1",
              { deadline, surfaced: Number(deadline !== null) });
            f.loop.accept({ type: "CorePipeline", card_id: 1, state: "waiting", reason: "Waiting for merge confirmation." });
            assert.equal(f.needs("merge_wait").length, 1);
            await drain();
            assert.equal(f.needs("merge_wait").length, 0, "a persisted stale confirmation alert is cleared");
          }
          assert.equal(db.getOpenRun(f.conn, 1)?.id, run?.id);
        }
        await approveFreshReview(f);
        await f.tick();
        await passAndSend(f, 3);
        await f.tick();
      });
      assert.equal(f.runner.jobs.length, 4);
      assert.equal(new Set(f.github.calls.map(({ key }) => key)).size, 4);
      assert.deepEqual(f.github.calls.map(({ candidate }) => candidate), Array(4).fill(f.github.candidate(1)));
      assert.equal(db.getOpenRun(f.conn, 1), undefined);
      assert.deepEqual(f.errors, []);
    });
  }

  for (const passed of [false, true]) {
    await t.test(passed ? "candidate inspection stalls after the gate passes" : "candidate inspection cannot prepare the gate", async (t) => {
      const f = setup(t);
      if (!passed) f.github.unmergeable.add(1);
      f.approve(1);
      await f.start();
      if (passed) {
        f.github.readable.clear();
        await passAndSend(f);
      }
      await f.tick(50);
      await recheck(f, "merge_wait", "check_merge", () => f.tick(50));
      assert.equal(f.github.calls.length, 0);
    });
  }

  for (const outcome of ["blocked", "recovered", "stopped", "finished"] as const) {
    await t.test(`train front is ${outcome}`, async (t) => {
      const f = setup(t, { cards: 2, file: outcome === "stopped" || outcome === "finished" });
      const reviewer = db.insertHost(f.conn, { name: "reviewer" }, f.clock.now(), null);
      db.addSlot(f.conn, reviewer, "reviewer", f.clock.now(), null);
      updateCardTaskPullRequest(f.conn, 1, null);
      f.approve(2);
      await f.start();
      await passAndSend(f);
      await f.tick(50);
      assert.equal(action(f, "train_stalled").cardId, 1);
      if (outcome === "recovered") {
        f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "open", head_sha: H1 });
        await drain();
        assert.equal(f.needs("train_stalled").length, 0, "a current PR observation clears the train alert");
        const review = db.getOpenRun(f.conn, 1)!;
        assert.equal(review.state, "running");
        assert.equal(review.base_sha, H1);
        const { launch_key } = review;
        f.loop.accept({ type: "RunReported", card_id: 1, launch_key,
          result: { verdict: "approve", reviewed_sha: H1, findings: [] } });
        await f.tick();
        await passAndSend(f, 1);
        assert.deepEqual(f.github.calls.map(({ candidate }) => candidate.pr_number), [1]);
        assert.equal(f.stage(), "done");
      } else if (outcome === "blocked") {
        await recheck(f, "train_stalled", "check_train", async () => {
          await drain();
          await f.tick(50);
        });
        assert.equal(f.github.calls.length, 0);
      } else {
        const batchId = db.getOpenMembership(f.conn, 1)!.batch_id;
        if (outcome === "stopped") {
          assert.equal(f.loop.accept({ type: "BatchCommand", batch_id: batchId, command: "stop" }).reason, "applied");
        } else {
          // Restore a finished batch with a stale alert whose deadline was already disarmed.
          db.run(f.conn, "UPDATE batch_card SET state = 'removed' WHERE batch_id = :batchId", { batchId });
          db.setBatchState(f.conn, batchId, "done", f.clock.now());
          db.run(f.conn, "UPDATE core_wait SET deadline_at = NULL, surfaced = 0 WHERE card_id = 1");
        }
        await f.restart();
        await f.tick(50);
        assert.equal(f.needs("train_stalled").length, 0, "a card outside the schedule no longer blocks a train");
        assert.equal(f.github.calls.length, 0);
      }
      assert.deepEqual(f.errors, []);
    });
  }

  await t.test("external merge evidence is outstanding", async (t) => {
    const f = setup(t, { file: true });
    f.github.readable.clear();
    f.approve(1);
    await f.start();
    f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "merged", head_sha: H2 });
    assert.equal(f.stage(), "review");

    await recheck(f, "merge_conflict", "acknowledge", () => {
      assert.deepEqual(action(f, "merge_conflict").options.map(({ id }) => id), ["check_merge", "drop"]);
      return f.tick(50);
    });
    await recheck(f, "merge_conflict", "check_merge", () => f.tick(50));
    await f.restart(0, false);
    await recheck(f, "merge_conflict", "check_merge", () => f.tick(50));
    f.github.heads.set(1, H2);
    f.github.confirm(f.github.candidate(1));
    f.github.readable.add(1);
    await f.restart();
    assert.equal(f.stage(), "done");
    assert.deepEqual(action(f, "merge_conflict").options.map(({ id }) => id), ["acknowledge"]);
    f.decide("merge_conflict", "acknowledge");
    await f.tick(50);
    assert.equal(f.needs("merge_conflict").length, 0);
    assert.deepEqual(f.errors, []);
  });

  function action(f: ReturnType<typeof setup>, kind: string) {
    const board = readNow(f.conn, readBoardRows(f.conn), { timezone: "UTC", dayStart: 0, runtimes: [] });
    const entries = personalizeSnapshot(board, "operator").needs.filter((entry) => entry.cardId === 1 && entry.kind === kind);
    assert.equal(entries.length, 1, `front card needs one ${kind} entry`);
    const [entry] = entries;
    assert.ok(entry!.options.some((option) => option.kind === "decide" && option.enabled), `${kind} must offer an owner decision`);
    return entry!;
  }

  async function recheck(f: ReturnType<typeof setup>, kind: string, option: string, advance: () => Promise<void>) {
    const first = action(f, kind);
    assert.ok(first.options.some((choice) => choice.id === option && choice.enabled));
    f.decide(kind, option);
    await advance();
    assert.notEqual(action(f, kind).id, first.id, "a failed check reopens the owner action");
  }
});

const OFFLINE_REPO = "example/tasks";
const REPO_ID = 1357;
const TEST_BEARER = "fixture";
const queueDb = db.openDatabase(":memory:");
const publicQueueId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
after(() => queueDb.close());

function createQueueAdmissionForFixture(
  bearer: Parameters<typeof createFixtureQueue>[0],
  options: Parameters<typeof createFixtureQueue>[1],
  checks: MergeQueueChecks,
) {
  return createFixtureQueue(bearer, options, checks, queueDb);
}

interface CommitEvidence {
  sha: string;
  parents?: { sha: string }[];
  tree?: { sha: string };
  message?: string;
}

const GATE_CHECK_NAME = "Full gate";
const OPEN_HEAD = { pr_number: 1, head_sha: H1, state: "open" };

class OfflineGitHub {
  readonly state = new GitHubDouble();
  readonly commits = new Map<string, CommitEvidence>();
  readonly requests: { path: string; key: string | null; method: string; authorization: string | null; body: unknown }[] = [];
  readonly options = {
    repositoryIds: new Map([[OFFLINE_REPO, REPO_ID]]),
    fetch: this.fetch.bind(this),
    singleSend: Object.assign((url: URL, init: RequestInit, stillEligible: () => boolean) => {
      if (!stillEligible()) throw new GitHubDispatchCancelled();
      return this.fetch(url, init);
    }, { [SINGLE_SEND]: true as const }),
    now: () => 1_000,
  };
  reply: "normal" | "lose-after-merge" | "not-mergeable" | "rate-limit" | "server-error" | "timeout" | "already-merged" = "normal";
  beforePut?: () => Response | void;
  beforePull?: (pr: number) => Response | void;
  beforeCheck?: (commitSha: string, key: string | null) => Response | void;
  beforeEnqueue?: () => Response | void;
  mergedAt?: number;
  repositoryId = REPO_ID;

  get puts() { return this.requests.filter(({ method }) => method === "PUT"); }
  get graph() { return this.requests.filter(({ path }) => path === "/graphql"); }
  get checks() { return this.requests.filter(({ path }) => path.endsWith("/check-runs")); }

  commit(candidate: MergeCandidate, evidence: Partial<CommitEvidence> = {}): CommitEvidence {
    const { base_sha, head_sha, candidate_sha } = candidate;
    const treeSha = createHash("sha1").update(JSON.stringify([base_sha, head_sha])).digest("hex");
    return { sha: candidate_sha, parents: [{ sha: base_sha }, { sha: head_sha }], tree: { sha: treeSha }, ...evidence };
  }

  confirm(candidate: MergeCandidate, evidence?: Partial<CommitEvidence>): void {
    this.commits.set(candidate.candidate_sha, this.commit(candidate, evidence));
    this.state.confirm(candidate);
  }

  async fetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const requestKey = headers.get("idempotency-key");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ path, key: requestKey, method, authorization: headers.get("authorization"), body });
    if (url.origin !== "https://api.github.com" || init?.redirect !== "manual") return Response.json({}, { status: 500 });
    if (path === "/graphql" && method === "POST") {
      return this.beforeEnqueue?.() ?? Response.json({ data: { enqueuePullRequest: {
        clientMutationId: body.variables.key, mergeQueueEntry: { id: "queue-entry" },
      } } });
    }
    if (path === `/repositories/${REPO_ID}/check-runs` && method === "POST") {
      return this.beforeCheck?.(body.head_sha, requestKey) ?? Response.json(body, { status: 201 });
    }
    const commit = new RegExp(`^/repositories/${REPO_ID}/git/commits/([a-f0-9]{40})$`).exec(path);
    if (commit) {
      const found = this.commits.get(commit[1]!);
      return found ? Response.json(found) : Response.json({}, { status: 404 });
    }
    const pull = new RegExp(`^/repositories/${REPO_ID}/pulls/([1-3])(/merge)?$`).exec(path);
    if (!pull || !this.state.readable.has(Number(pull[1]))) return Response.json({}, { status: 404 });
    const pr = Number(pull[1]);
    if (method === "PUT" && pull[2]) {
      const override = this.beforePut?.();
      if (override) return override;
      if (this.reply === "timeout") {
        return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true }));
      }
      if (this.reply === "server-error") return Response.json({}, { status: 503 });
      if (this.reply === "rate-limit") return Response.json({}, { status: 429, headers: { "retry-after": "10" } });
      if (this.reply === "not-mergeable") return Response.json({ message: "Pull Request is not mergeable" }, { status: 405 });
      const candidate = this.state.candidate(pr);
      if (this.reply === "already-merged") {
        this.confirm(candidate);
        return Response.json({ message: "Pull Request is already merged" }, { status: 405 });
      }
      if (body.sha !== candidate.head_sha) return Response.json({ message: "Head sha was modified" }, { status: 409 });
      const landed = { ...candidate, candidate_sha: createHash("sha1").update(`landed:${candidate.candidate_sha}`).digest("hex") };
      this.confirm(landed, { tree: this.commits.get(candidate.candidate_sha)?.tree ?? this.commit(candidate).tree });
      if (this.reply === "lose-after-merge") throw new Error("delivery reply lost");
      return Response.json({ merged: true, sha: landed.candidate_sha });
    }
    if (method !== "GET" || pull[2]) return Response.json({}, { status: 404 });
    const override = this.beforePull?.(pr);
    if (override) return override;
    const landed = this.state.merged.get(pr);
    const current = landed ?? this.state.candidate(pr);
    const mergeable = !this.state.unmergeable.has(pr);
    if (!landed && mergeable && !this.commits.has(current.candidate_sha)) {
      this.commits.set(current.candidate_sha, this.commit(current));
    }
    return Response.json({
      number: pr, node_id: `pull-${pr}`, state: landed ? "closed" : "open", merged: !!landed,
      ...(landed && this.mergedAt !== undefined && { merged_at: new Date(this.mergedAt).toISOString() }),
      head: { sha: current.head_sha },
      base: { ref: current.target_branch, sha: this.state.bases.get(current.target_branch), repo: { id: this.repositoryId } },
      mergeable, merge_commit_sha: mergeable ? current.candidate_sha : null,
    });
  }
}

function restFixture(t: TestContext, options: Parameters<typeof setup>[1] = {}, beforeBearer?: () => void) {
  const http = new OfflineGitHub();
  const credentials: string[] = [];
  const admission = createRestAdmissionForFixture(storedGitHubBearer({
    useStored: async (name, use) => {
      beforeBearer?.();
      credentials.push(name);
      if (name !== CONNECTIONS[0].secretName) return;
      // The same synchronous credential consumption used by the encrypted settings store.
      const value = Buffer.from(TEST_BEARER);
      const result = use(value);
      value.fill(0);
      return result;
    },
  }), http.options);
  const f = setup(t, { ...options, admission });
  return { f, http, credentials, admission };
}

test("offline G1 and M1 record the exact candidate and deliver only in train order", async (t) => {
  const { f, http, credentials } = restFixture(t, { cards: 2 });
  http.mergedAt = f.clock.now();
  f.approve(1);
  f.approve(2);
  await f.start();
  const initialA = http.state.candidate(1);
  const initialB = http.state.candidate(2);
  assert.equal(f.attempts()[0]!.candidate_sha, initialA.candidate_sha);
  assert.equal(f.attempts(2)[0]!.candidate_sha, initialB.candidate_sha);
  f.runner.pass(1);
  await f.tick();
  assert.equal(http.puts.length, 0);
  assert.equal(f.intentCount(), 0);
  f.runner.pass(0);
  await f.tick();
  await f.tick();
  assert.equal(http.puts.length, 1);
  const firstMerge = http.puts[0]!.body as Record<string, unknown>;
  assert.equal(firstMerge.sha, H1);
  assert.equal(firstMerge.merge_method, "merge");
  assert.equal(firstMerge.commit_message, undefined);
  assert.equal(f.stage(), "done");
  const closed = db.getCard(f.conn, 1)!;
  assert.equal(closed.source_merged_at, http.mergedAt);
  assert.ok(closed.closed_at! > http.mergedAt, "the core observed the source merge later");
  assert.equal(f.stage(2), "gate");
  const landedA = http.state.merged.get(1)!;
  assert.notEqual(landedA.candidate_sha, initialA.candidate_sha);
  assert.equal(f.attempts(2)[1]!.base_sha, landedA.candidate_sha);
  assert.notEqual(f.attempts(2)[1]!.candidate_sha, initialB.candidate_sha);
  f.runner.pass(2);
  await f.tick();
  await f.tick();
  assert.deepEqual(http.puts.map(({ path }) => path), [1, 2].map((n) => `/repositories/${REPO_ID}/pulls/${n}/merge`));
  assert.equal(f.stage(2), "done");
  assert.deepEqual(db.all<{ gated: number; candidate_sha: string }>(f.conn,
    "SELECT gated, candidate_sha FROM merge_observation ORDER BY card_id").map((row) => ({ ...row })),
  [1, 2].map((pr) => ({ gated: 1, candidate_sha: http.state.merged.get(pr)!.candidate_sha })));
  assert.equal(f.needs("merge_conflict").length, 0);
  assert.ok(http.requests.every(({ authorization }) => authorization === `Bearer ${TEST_BEARER}`));
  assert.ok(credentials.every((name) => name === CONNECTIONS[0].secretName));
  assert.ok(http.puts.every(({ key }) => key?.startsWith("merge:")));
});

test("the core gate supplies exact merge and reviewer evidence to routing history", async (t) => {
  const { f, http } = restFixture(t);
  const card = db.getCard(f.conn, 1)!;
  const at = f.clock.now();
  const policy = f.loop.policyFor(card.project_id);
  db.updateCardDetails(f.conn, card.id, { title: card.title, url: card.url, size: "s", risk: "low", task_type: "feature" });
  const worker = db.insertHost(f.conn, { name: "Worker" }, at, f.user);
  const reviewer = db.insertHost(f.conn, { name: "Reviewer" }, at, f.user);
  const work = db.reserveRun(f.conn, { card_id: card.id, host_id: worker, kind: "work", deadline_at: at + 30_000 }, at);
  db.transitionRun(f.conn, work.id, "starting", at, "test");
  db.transitionRun(f.conn, work.id, "succeeded", at, "test");
  const review = db.reserveRun(f.conn, { card_id: card.id, kind: "review", host_id: reviewer,
    base_sha: H1, review_pr_number: 1, deadline_at: at + 30_000 }, at);
  recordRoutingContext(f.conn, review, policy);
  db.transitionRun(f.conn, review.id, "starting", at, "test");
  db.transitionRun(f.conn, review.id, "running", at, "test", { external_ref: "reviewer-run" });
  const effective = { runtime: "cli-ssh", model: "claude/review", effort: "medium", speed: "standard" };
  f.loop.accept({ type: "RunSettingsObserved", run_id: review.id, external_ref: "reviewer-run", effective });
  const { launch_key } = review;
  f.loop.accept({ type: "RunReported", card_id: card.id, launch_key,
    result: { verdict: "approve", reviewed_sha: H1, findings: [] } });

  http.beforePut = () => { http.mergedAt = f.clock.now(); };
  await f.start();
  f.runner.pass(0);
  await f.tick();
  await f.tick();
  assert.equal(f.stage(), "done");
  assert.equal(db.getCard(f.conn, card.id)?.source_merged_at, http.mergedAt);
  const outcome = readRoutingHistory(f.conn, [card.project_id], at, f.clock.now() + 1)?.find((entry) => entry.kind === "review");
  assert.equal(outcome?.reviewer_profile, JSON.stringify(["cli-ssh", "claude/review", "medium", "standard"]));
  assert.equal(outcome.escaped_defects, null);
});

test("offline G2 and M2 feed the REST head rejection through the single head recorder", async (t) => {
  const { f, http } = restFixture(t);
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  http.beforePut = () => { http.state.heads.set(1, H2); };
  await f.tick();
  await f.tick();
  assert.equal(http.puts.length, 1);
  assert.equal(http.state.merged.size, 0);
  assert.equal(f.stage(), "review");
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H2);
  assert.equal(db.getCard(f.conn, 1)?.task_pull_request, JSON.stringify([1, "open", H2]));
  assert.notEqual(f.attempts()[0]!.invalidated_at, null);
  assert.equal(db.one<{ resolution: string }>(f.conn, "SELECT resolution FROM merge_intent")?.resolution, "changed");
});

for (const status of [409, 422]) {
  test(`offline M2 HTTP ${status} voids the approval even when a reread sees H1 on a new base`, async (t) => {
    const { f, http } = restFixture(t);
    f.approve(1);
    await f.start();
    f.runner.pass(0);
    http.beforePut = () => {
      http.state.heads.set(1, H2);
      const rejection = Response.json({ message: "Head sha was modified" }, { status });
      http.state.heads.set(1, H1);
      http.state.bases.set("main", B2);
      return rejection;
    };
    await f.tick();
    await f.tick();
    assert.equal(http.puts.length, 1);
    assert.equal(f.stage(), "review");
    assert.equal(db.getCard(f.conn, 1)?.head_sha, H1);
    assert.equal(db.one(f.conn, "SELECT * FROM gate_review WHERE invalidated_at IS NULL"), undefined);
    assert.equal(f.attempts().length, 1, "the new base cannot use the old approval to start a gate");
  });
}

for (const during of ["REST pull", "REST credential", "queue group"] as const) {
  test(`offline M2 a head round trip during the adapter's ${during} prevents dispatch`, async (t) => {
    let claimed = false;
    let observed = false;
    const options = { checkpoint: (point, row) => {
      if (point === "claim_committed" && row.kind === "merge") claimed = true;
    } } satisfies Parameters<typeof setup>[1];
    let reads = 0;
    const fixture = during === "queue group" ? undefined : restFixture(t, options, () => {
      if (during === "REST credential" && claimed && ++reads === 2) observe();
    });
    const http = fixture?.http ?? new OfflineGitHub();
    const queue = createQueueAdmissionForFixture((use) => use(TEST_BEARER), http.options, {
      observe: async () => {
        if (during === "queue group") observe();
        return http.state.candidate(1);
      },
      checkName: GATE_CHECK_NAME,
    });
    const f = fixture?.f ?? setup(t, { ...options, admission: queue });
    if (during === "REST pull") http.beforePull = observe;
    function observe() {
      if (!claimed || observed) return;
      observed = true;
      for (const head_sha of [H2, H1]) {
        http.state.heads.set(1, head_sha);
        f.loop.accept({ type: "PullRequestObserved", card_id: 1, number: 1, state: "open", head_sha });
      }
    }

    f.approve(1);
    await f.start();
    f.runner.pass(0);
    await f.tick();
    await f.tick();
    assert.equal(observed, true);
    assert.equal(http.puts.length + http.checks.length, 0);
    assert.equal(f.stage(), "review");
    assert.equal(db.getCard(f.conn, 1)?.head_sha, H1);
    assert.equal(db.listOutboxInState(f.conn, "cancelled").filter(({ kind }) => kind === "merge").length, 1);
  });
}

test("offline G3 and M2 cancel a superseded gate and regate base and target changes before PUT", async (t) => {
  let retarget = () => {};
  const { f, http } = restFixture(t, { checkpoint: (point, row) => {
    if (point === "claim_committed" && row.kind === "merge") retarget();
  } });
  f.approve(1);
  await f.start();
  http.state.bases.set("main", B2);
  await f.tick();
  await f.tick();
  assert.equal(f.runner.jobs[0]?.signal.aborted, true);
  assert.equal(f.attempts()[1]!.base_sha, B2);
  f.runner.pass(1);
  retarget = () => http.state.branches.set(1, "release");
  await f.tick();
  await f.tick();
  assert.equal(http.puts.length, 0);
  assert.equal(f.attempts()[2]!.target_branch, "release");
  assert.equal(db.getCard(f.conn, 1)?.head_sha, H1);
  assert.equal(f.stage(), "gate");
});

test("offline G4 a real GitHub candidate still needs a full passing gate before any delivery", async (t) => {
  const { f, http } = restFixture(t);
  f.approve(1);
  await f.start();
  await f.tick(90);
  f.runner.pass(0);
  await f.tick();
  assert.equal(f.runner.jobs[0]?.signal.aborted, true);
  assert.equal(f.attempts()[0]!.state, "failed");
  assert.equal(f.needs("gate_failed").length, 1);
  assert.equal(http.puts.length, 0);
});

test("offline M3 confirm a lost delivery after restart without a second PUT", async (t) => {
  const { f, http } = restFixture(t, { file: true });
  http.reply = "lose-after-merge";
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await f.tick();
  await f.tick();
  assert.equal(f.stage(), "merge");
  assert.equal(http.puts.length, 1);
  await f.restart();
  await f.tick();
  assert.equal(f.stage(), "done");
  assert.equal(http.puts.length, 1);
  const evidence = db.one<{ gated: number; rest_intent_key: string }>(f.conn, "SELECT gated, rest_intent_key FROM merge_observation");
  assert.equal(evidence?.gated, 1);
  assert.equal(evidence?.rest_intent_key, http.puts[0]?.key);
});

for (const reply of ["truncated JSON", "invalid SHA", "empty 2xx"] as const) {
  test(`offline REST success with ${reply} needs owner acknowledgment after restart`, async (t) => {
    let recordedReply: string | null | undefined;
    let recordedOutcome: string | null | undefined;
    const { f, http } = restFixture(t, { file: true, checkpoint(point, row) {
      if (point !== "delivery_returned" || row.kind !== "merge") return;
      recordedReply = db.one<{ rest_accepted_sha: string | null }>(f.conn,
        "SELECT rest_accepted_sha FROM merge_intent WHERE outbox_id = :id", { id: row.id })?.rest_accepted_sha;
      recordedOutcome = db.getOutbox(f.conn, row.id)?.last_error;
      if (reply === "truncated JSON") void f.loop.stop();
    } });
    f.approve(1);
    await f.start();
    const tested = http.state.candidate(1);
    http.beforePut = () => {
      if (reply === "truncated JSON") return new Response('{"merged":', { status: 200 });
      if (reply === "invalid SHA") return Response.json({ merged: true, sha: "invalid" });
      return new Response(null, { status: 204 });
    };
    f.runner.pass(0);
    await f.tick();
    await f.tick();
    assert.equal(f.stage(), "merge");
    assert.equal(http.puts.length, 1);
    if (reply === "truncated JSON") {
      assert.equal(db.listOutboxInState(f.conn, "sending").filter(({ kind }) => kind === "merge").length, 1);
    } else {
      assert.deepEqual(f.errors, []);
    }
    await f.restart();

    http.confirm({ ...tested, candidate_sha: reply === "invalid SHA" ? tested.candidate_sha : "f".repeat(40) });
    await f.tick();
    assert.equal(f.stage(), "done");
    assert.equal(http.puts.length, 1);
    assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, 0);
    assert.equal(f.needs("merge_conflict").length, 1);
    assert.equal(recordedReply, "", "invalid success evidence is durable when delivery_returned runs");
    assert.equal(recordedOutcome, "merge_reply_invalid_success_evidence");
    f.decide("merge_conflict", "acknowledge");
    assert.equal(f.needs("merge_conflict").length, 0);
  });
}

for (const landing of ["same tree", "different tree", "contradictory PUT SHA", "contradictory PUT SHA after restart",
  "missing PUT SHA", "squash or rebase", "new base", "different second parent", "missing tested tree"] as const) {
  test(`offline REST settles a ${landing} landing using tested content and PUT evidence`, async (t) => {
    const delayed = landing === "contradictory PUT SHA after restart";
    const contradiction = landing === "contradictory PUT SHA" || delayed;
    const { f, http, admission } = restFixture(t, { file: delayed });
    f.approve(1);
    await f.start();
    const tested = http.state.candidate(1);
    const landed = { ...tested, candidate_sha: "f".repeat(40) };
    const tree = http.commits.get(tested.candidate_sha)!.tree!;
    function ownerMerge() {
      const key = http.puts[0]!.key!;
      http.confirm(landed, {
        // The old marker is attacker-controlled and supplies no evidence.
        message: landing === "same tree" ? "Manual merge" : `Merge intent: ${createHash("sha256").update(key).digest("hex")}`,
        parents: landing === "squash or rebase" ? [{ sha: B1 }] :
          [{ sha: landing === "new base" ? B2 : B1 }, { sha: landing === "different second parent" ? H2 : H1 }],
        tree: landing === "different tree" ? { sha: B2 } : tree,
      });
      if (landing === "missing tested tree") http.commits.delete(tested.candidate_sha);
    }
    http.beforePut = () => {
      if (!delayed) ownerMerge();
      if (contradiction) return Response.json({ merged: true, sha: H2 });
      if (landing === "missing PUT SHA") return Response.json({ merged: true });
      return Response.json({}, { status: 503 });
    };
    f.runner.pass(0);
    await f.tick();
    await f.tick();
    if (delayed) {
      assert.equal(f.stage(), "merge");
      assert.equal(db.one<{ rest_accepted_sha: string }>(f.conn, "SELECT rest_accepted_sha FROM merge_intent")?.rest_accepted_sha, H2);
      await f.restart();
      ownerMerge();
    }
    await f.tick();
    // An owner merge with the exact tested tree and parents is credited by design.
    const credited = landing === "same tree";
    assert.equal(f.stage(), "done");
    assert.equal(http.puts.length, 1);
    assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, Number(credited));
    assert.equal(f.needs("merge_conflict").length, credited ? 0 : 1);
    if (landing === "new base") {
      const result = await admission.lookup(OFFLINE_REPO, tested, http.puts[0]!.key!, new AbortController().signal);
      assert.equal(result.state === "merged" && result.external, true);
    }
  });
}

for (const interruption of ["shutdown", "settlement exception"] as const) {
  test(`offline REST gives no gated credit after a ${interruption} before persistence`, async (t) => {
    let interrupted = false;
    const { f, http } = restFixture(t, { file: true, checkpoint(step, row) {
      if (step !== "delivery_returned" || row.kind !== "merge") return;
      interrupted = true;
      if (interruption === "shutdown") void f.loop.stop();
      throw new Error("Interrupted before reply persistence");
    } });
    f.approve(1);
    await f.start();
    const tested = http.state.candidate(1);
    http.beforePut = () => Response.json({ merged: true, sha: H2 });
    f.runner.pass(0);
    await f.tick();
    await f.tick();
    assert.equal(interrupted, true);
    assert.equal(db.one<{ rest_accepted_sha: string | null }>(f.conn,
      "SELECT rest_accepted_sha FROM merge_intent")?.rest_accepted_sha, null);
    if (interruption === "shutdown") {
      assert.equal(db.listOutboxInState(f.conn, "sending").filter(({ kind }) => kind === "merge").length, 1);
    }
    await f.restart();
    http.confirm({ ...tested, candidate_sha: "f".repeat(40) });
    await f.tick();
    assert.equal(f.stage(), "done");
    assert.equal(http.puts.length, 1);
    assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, 0);
    assert.equal(f.needs("merge_conflict").length, 1);
  });
}

test("offline M4 and M5 open PRs and outages retain ambiguous delivery until conflicting landing evidence arrives", async (t) => {
  const { f, http } = restFixture(t, { cards: 2, file: true });
  http.reply = "server-error";
  f.approve(1);
  f.approve(2);
  await f.start();
  f.runner.pass(0);
  f.runner.pass(1);
  await f.tick();
  await f.tick();
  assert.equal(db.listOutboxInState(f.conn, "unknown").find(({ kind }) => kind === "merge")?.attempts, 1);
  await f.tick();
  http.state.readable.delete(1);
  await f.tick(50);
  await f.restart();
  assert.equal(f.needs("merge_wait").length, 1);
  assert.equal(f.intentCount(), 1);
  assert.equal(http.puts.length, 1);
  http.state.readable.add(1);
  const different = { ...http.state.candidate(1), candidate_sha: "f".repeat(40) };
  http.confirm(different, { tree: { sha: B2 } });
  await f.tick();
  assert.equal(f.stage(), "done");
  assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, 0);
  assert.equal(f.needs("merge_conflict").length, 1);
  assert.equal(f.needs("merge_wait").length, 0);
  assert.equal(http.puts.length, 1);
});

for (const response of ["open", "incomplete", "missing repo ID", "conflicting repo ID", "wrong PR number"] as const) {
  test(`offline M4 reconciliation preserves a changed head in a PR reply with ${response} evidence`, async (t) => {
    const { f, http, admission } = restFixture(t);
    // Exercise the returned observation used by ports that do not report an early head.
    const lookup = admission.lookup;
    admission.lookup = (repo, candidate, key, signal) => lookup(repo, candidate, key, signal);
    http.reply = "server-error";
    f.approve(1);
    await f.start();
    f.runner.pass(0);
    await f.tick();
    await f.tick();
    assert.equal(http.puts.length, 1);
    http.state.heads.set(1, H2);
    if (response !== "open") http.beforePull = () => Response.json({
      number: response === "wrong PR number" ? 2 : 1, head: { sha: H2 },
      base: { repo: response === "missing repo ID" ? {} : { id: response === "conflicting repo ID" ? REPO_ID + 1 : REPO_ID } },
    });
    await f.tick();
    const invalidated = f.attempts()[0]!.invalidated_at;
    http.beforePull = undefined;
    http.state.heads.set(1, H1);
    await f.tick();

    const reviewed = db.one(f.conn, "SELECT * FROM gate_review WHERE invalidated_at IS NULL");
    if (response === "wrong PR number") {
      assert.equal(invalidated, null);
      assert.ok(reviewed);
    } else {
      assert.notEqual(invalidated, null, "the lookup itself witnessed H2 and voided the pass");
      assert.equal(reviewed, undefined);
    }
    assert.equal(db.listOutboxInState(f.conn, "unknown").filter(({ kind }) => kind === "merge").length, 1);
    assert.equal(http.puts.length, 1);
  });
}

test("a GitHub admission write sends once when a loopback server replies 421", async (t) => {
  const connections: (string | undefined)[] = [];
  const agents: (string | undefined)[] = [];
  let eligibilityChecks = 0;
  const server = createServer((request, response) => {
    request.resume();
    connections.push(request.headers.connection);
    agents.push(request.headers["user-agent"]);
    if (connections.length === 1) response.writeHead(421);
    else response.writeHead(200);
    response.end("{}");
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const client = new GitHubHttp(TEST_BEARER, {});
  const url = new URL(`http://127.0.0.1:${address.port}/merge`);
  const response = await client.request(url, {
    method: "PUT", body: { sha: H1 }, singleSend: true,
    stillEligible: () => ++eligibilityChecks === 1,
  });
  await response.text();
  assert.equal(connections.length, 1, "one eligibility decision must authorize only one physical request");
  assert.deepEqual(connections, ["close"]);
  assert.deepEqual(agents, ["Merge-Queue-Client"]);
  assert.equal(eligibilityChecks, 1);
  assert.equal(response.status, 421);
  await assert.rejects(client.request(url, {
    method: "PUT", body: { sha: H1 }, singleSend: true, stillEligible: () => false,
  }), GitHubDispatchCancelled);
  assert.equal(connections.length, 1, "a failed eligibility check cannot send any HTTP bytes");
});

test("offline REST refuses an unmarked retrying write transport", async () => {
  const http = new OfflineGitHub();
  let sends = 0;
  const fetchWithRetry: typeof fetch = async (input, init) => {
    if (init?.method !== "PUT") return http.fetch(input, init);
    sends += 2;
    return Response.json({}, { status: 503 });
  };
  const admission = createRestAdmissionForFixture((use) => use(TEST_BEARER), {
    repositoryIds: http.options.repositoryIds, fetch: fetchWithRetry,
    singleSend: fetchWithRetry as unknown as SingleSendTransport, // Simulate an untyped caller bypassing the compile-time check.
  });
  const candidate = http.state.candidate(1);
  await admission.merge(OFFLINE_REPO, candidate, "fixture", new AbortController().signal, () => true);
  assert.equal(sends, 0);
});

test("offline queue never invokes a caller-supplied check publisher that can replay writes", async () => {
  const http = new OfflineGitHub();
  const candidate = http.state.candidate(1);
  let sends = 0;
  const retryingChecks = {
    checkName: GATE_CHECK_NAME,
    observe: async () => candidate,
    pass: async () => { sends += 2; return "accepted" as const; },
  };
  const admission = createQueueAdmissionForFixture((use) => use(TEST_BEARER), http.options, retryingChecks);
  await admission.merge(OFFLINE_REPO, candidate, "fixture", new AbortController().signal, () => true);
  assert.equal(sends, 0);
  assert.equal(http.checks.length, 1);
});

for (const operation of ["enqueue", "publish"] as const) {
  test(`offline queue rechecks eligibility after credentials are prepared for ${operation}`, async () => {
    const http = new OfflineGitHub();
    const candidate = http.state.candidate(1);
    const signal = new AbortController().signal;
    let credentials = 0;
    let eligible = true;
    const admission = createQueueAdmissionForFixture(async (use) => {
      if (++credentials === 2) eligible = false;
      return use(TEST_BEARER);
    }, http.options, {
      checkName: GATE_CHECK_NAME,
      observe: async () => operation === "publish" ? candidate : null,
    });
    const result = operation === "publish"
      ? await admission.merge(OFFLINE_REPO, candidate, "fixture", signal, () => eligible)
      : await admission.enqueue(OFFLINE_REPO, candidate, "fixture", signal, () => eligible);
    assert.deepEqual(result, { state: "absent", observed_head: OPEN_HEAD });
    assert.equal(credentials, 2);
    assert.equal(http.graph.length + http.checks.length, 0);
  });
}

for (const operation of ["merge", "enqueue", "publish"] as const) {
  for (const behavior of ["revokes eligibility on connect", "skips eligibility check"] as const) {
    test(`offline ${operation} fails closed when an injected write ${behavior}`, async () => {
      const http = new OfflineGitHub();
      const candidate = http.state.candidate(1);
      let eligible = true;
      const options = {
        ...http.options,
        singleSend: Object.assign(async (url: URL, init: RequestInit, stillEligible: () => boolean) => {
          await Promise.resolve(); // Connection setup completes after dispatch begins.
          if (behavior === "revokes eligibility on connect") {
            eligible = false;
            if (!stillEligible()) throw new GitHubDispatchCancelled();
          }
          return http.fetch(url, init);
        }, { [SINGLE_SEND]: true as const }),
      };
      const signal = new AbortController().signal;
      const bearer = (use: (token: string) => Promise<Response>) => use(TEST_BEARER);
      const queue = createQueueAdmissionForFixture(bearer, options, {
        checkName: GATE_CHECK_NAME,
        observe: async () => operation === "publish" ? candidate : null,
      });
      const attempt = operation === "merge" ? createRestAdmissionForFixture(bearer, options).merge
        : operation === "enqueue" ? queue.enqueue : queue.merge;
      const result = await attempt(OFFLINE_REPO, candidate, "fixture", signal, () => eligible);
      if (behavior === "revokes eligibility on connect") {
        assert.equal(http.puts.length + http.graph.length + http.checks.length, 0);
        assert.deepEqual(result, { state: "absent", observed_head: OPEN_HEAD });
      } else {
        assert.equal(http.puts.length + http.graph.length + http.checks.length, 1);
        assert.deepEqual(result, { state: "unknown", observed_head: OPEN_HEAD });
      }
    });
  }
}

test("offline production admission does not use a marked fixture write transport", async () => {
  const http = new OfflineGitHub();
  const candidate = http.state.candidate(1);
  const bearer = (use: (token: string) => Promise<Response>) => use(TEST_BEARER);
  const rest = createRestAdmission(bearer, http.options);
  let group: MergeCandidate | null = null;
  const queue = createQueueAdmission(bearer, http.options, {
    checkName: GATE_CHECK_NAME, observe: async () => group,
  }, queueDb);
  const signal = new AbortController().signal;
  assert.deepEqual(await rest.merge(OFFLINE_REPO, candidate, "fixture", signal, () => true), { state: "absent", observed_head: OPEN_HEAD });
  assert.deepEqual(await queue.enqueue(OFFLINE_REPO, candidate, "fixture", signal, () => true), { state: "absent", observed_head: OPEN_HEAD });
  group = candidate;
  assert.deepEqual(await queue.merge(OFFLINE_REPO, candidate, "fixture", signal, () => true), { state: "absent", observed_head: OPEN_HEAD });
  assert.equal(http.puts.length + http.graph.length + http.checks.length, 0);
});

for (const identity of ["missing", "conflicting"] as const) {
  test(`offline enqueue preserves a changed head after an ambiguous reply with ${identity} repository identity`, async () => {
    const http = new OfflineGitHub();
    const target = http.state.candidate(1);
    http.beforeEnqueue = () => {
      http.beforePull = () => Response.json({
        number: 1, head: { sha: H2 },
        base: { repo: identity === "missing" ? {} : { id: REPO_ID + 1 } },
      });
      return Response.json({ errors: [{ message: "Unknown outcome" }] });
    };
    const queue = createQueueAdmissionForFixture((use) => use(TEST_BEARER), http.options, {
      checkName: GATE_CHECK_NAME, observe: async () => null,
    });
    const result = await queue.enqueue(OFFLINE_REPO, target, "fixture", new AbortController().signal, () => true);
    assert.equal(http.graph.length, 1);
    assert.deepEqual(result, { state: "unknown", observed_head: { pr_number: 1, head_sha: H2 } });
  });
}

test("offline enqueue refuses a target with no base SHA even when the pull reply also lacks it", async () => {
  const http = new OfflineGitHub();
  const target = { ...http.state.candidate(1), base_sha: "" };
  http.state.bases.delete(target.target_branch);
  const queue = createQueueAdmissionForFixture((use) => use(TEST_BEARER), http.options, {
    checkName: GATE_CHECK_NAME, observe: async () => null,
  });
  const result = await queue.enqueue(OFFLINE_REPO, target, "fixture", new AbortController().signal, () => true);
  assert.equal(http.graph.length, 0);
  assert.deepEqual(result, { state: "absent" });
});

test("offline REST retries a definite refusal with the same key after fresh inspection", async (t) => {
  const { f, http } = restFixture(t);
  http.reply = "not-mergeable";
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await f.tick();
  await f.tick();
  assert.equal(http.puts.length, 1);
  assert.equal(db.listOutboxInState(f.conn, "pending").find(({ kind }) => kind === "merge")?.dedupe_key, http.puts[0]!.key);
  http.state.unmergeable.add(1);
  await f.tick();
  assert.equal(http.puts.length, 1);
  http.state.unmergeable.delete(1);
  http.reply = "normal";
  await f.tick();
  assert.equal(http.puts.length, 2);
  assert.equal(http.puts[0]!.key, http.puts[1]!.key);
  assert.equal(f.stage(), "done");
});

test("offline REST handles rate limiting, mismatched repository identity, and cancellation", async (t) => {
  const { admission, http } = restFixture(t);
  const candidate = http.state.candidate(1);
  const signal = new AbortController().signal;
  assert.deepEqual(await admission.inspect("example/renamed", 1, signal), { state: "unavailable" });
  assert.equal(http.requests.length, 0);
  http.repositoryId = REPO_ID + 1;
  const observed_head = { pr_number: 1, head_sha: H1 };
  assert.deepEqual(await admission.inspect(OFFLINE_REPO, 1, signal), { state: "unavailable", observed_head });
  assert.deepEqual(await admission.merge(OFFLINE_REPO, candidate, "fixture", signal, () => true), { state: "absent", observed_head });
  assert.equal(http.puts.length, 0);
  http.repositoryId = REPO_ID;
  http.reply = "timeout";
  const stop = new AbortController();
  const pending = admission.merge(OFFLINE_REPO, candidate, "fixture", stop.signal, () => true);
  await drain();
  assert.equal(http.puts.length, 1);
  stop.abort();
  assert.deepEqual(await pending, { state: "unknown", observed_head: OPEN_HEAD });
  assert.deepEqual(await admission.lookup(OFFLINE_REPO, candidate, "fixture", signal), {
    state: "unknown", observed_head: { pr_number: 1, head_sha: H1, state: "open" },
  });
  http.reply = "rate-limit";
  assert.deepEqual(await admission.merge(OFFLINE_REPO, candidate, "fixture", signal, () => true),
    { state: "absent", observed_head: OPEN_HEAD });
  assert.equal(http.puts.length, 2);
  assert.deepEqual(await admission.merge(OFFLINE_REPO, candidate, "fixture", signal, () => true), { state: "absent" });
  assert.equal(http.puts.length, 2);
});

for (const mismatch of ["intent key", "base"] as const) {
  test(`offline REST landing evidence with a different ${mismatch} stays external`, async (t) => {
    const f = setup(t);
    const merge = f.github.merge;
    f.github.merge = async (...args) => {
      const result = await merge(...args);
      if (result.state !== "merged") return result;
      return {
        ...result,
        candidate: mismatch === "base" ? { ...result.candidate, base_sha: B2 } : result.candidate,
        rest_accepted_sha: result.candidate.candidate_sha,
        rest_intent_key: mismatch === "intent key" ? "foreign" : args[2],
      };
    };
    f.approve(1);
    await f.start();
    f.runner.pass(0);
    await f.tick();
    await f.tick();
    assert.equal(f.stage(), "done");
    assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, 0);
    assert.equal(f.needs("merge_conflict").length, 1);
    assert.deepEqual(f.errors, []);
  });
}

test("SQLite requires the REST intent key, matching pull target, and consistent PUT evidence for a fresh landed SHA", async (t) => {
  let assertGuard = () => {};
  const f = setup(t, { checkpoint: (point, row) => {
    if (point === "claim_committed" && row.kind === "merge") assertGuard();
  } });
  f.approve(1);
  await f.start();
  const tested = f.attempts()[0]!;
  let verified = false;
  assertGuard = () => {
    const intent = db.one<{ outbox_id: number; dedupe_key: string }>(f.conn,
      "SELECT i.outbox_id, o.dedupe_key FROM merge_intent i JOIN outbox o ON o.id = i.outbox_id")!;
    const insert = f.conn.prepare(`INSERT INTO merge_observation
      (card_id, pr_number, head_sha, target_branch, base_sha, candidate_sha, outbox_id, gated, observed_at, rest_intent_key)
      VALUES (1, 1, ?, 'main', ?, ?, ?, 1, ?, ?)`);
    for (const [base, key] of [[tested.base_sha, null], [tested.base_sha, "foreign"], [B2, intent.dedupe_key]] as const) {
      assert.throws(() => insert.run(tested.head_sha, base, B1, intent.outbox_id, f.clock.now(), key),
        /merge confirmation must match/);
    }
    db.run(f.conn, "UPDATE merge_intent SET rest_accepted_sha = :sha WHERE outbox_id = :id",
      { id: intent.outbox_id, sha: tested.candidate_sha });
    assert.throws(() => insert.run(tested.head_sha, tested.base_sha, B1, intent.outbox_id, f.clock.now(), intent.dedupe_key),
      /merge confirmation must match/);
    assert.throws(() => db.run(f.conn, "UPDATE merge_intent SET rest_accepted_sha = :sha", { sha: B1 }), /append-only/);
    verified = true;
  };
  f.runner.pass(0);
  await f.tick();
  await f.tick();
  assert.equal(verified, true);
  assert.equal(f.stage(), "done");
  assert.deepEqual(f.errors, []);
});

test("offline REST already-merged refusal stays external even if the observed candidate matches", async (t) => {
  const { f, http } = restFixture(t);
  http.reply = "already-merged";
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await f.tick();
  await f.tick();
  assert.equal(f.stage(), "done");
  assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, 0);
  assert.equal(f.needs("merge_conflict").length, 1);
});

test("offline queue prepares one reviewed PR and admits only the gated group SHA", async (t) => {
  for (const landing of ["matching", "different"] as const) {
    await t.test(landing, async (t) => {
      const http = new OfflineGitHub();
      const target = http.state.candidate(1);
      const group = { ...target, candidate_sha: "d".repeat(40) };
      let active: MergeCandidate | null = null;
      const checks: MergeQueueChecks = {
        checkName: GATE_CHECK_NAME,
        observe: async (id) => id === REPO_ID ? active : null,
      };
      const admission = createQueueAdmissionForFixture((use) => use(TEST_BEARER), http.options, checks);
      const f = setup(t, { admission, cards: 2 });
      const signal = new AbortController().signal;
      f.approve(1);
      await f.start();
      assert.equal(f.attempts().length, 0);
      assert.deepEqual(await admission.enqueue(OFFLINE_REPO, target, "prepare-1", signal, () => true), { state: "pending" });
      assert.equal(http.graph.length, 1);
      const enqueue = http.graph[0]!.body as { query: string; variables: Record<string, string> };
      assert.match(enqueue.query, /expectedHeadOid: \$head/);
      const enqueueId = http.graph[0]!.key!;
      assert.match(enqueueId, publicQueueId);
      assert.deepEqual(enqueue.variables, { pull: "pull-1", head: H1, key: enqueueId });
      active = group;
      await f.tick();
      assert.equal(f.attempts()[0]!.candidate_sha, group.candidate_sha);
      assert.equal(http.checks.length, 0);
      f.runner.pass(0);
      await f.tick();
      await f.tick();
      assert.equal(f.stage(), "merge");
      assert.equal(http.checks.length, 1);
      const check = http.checks[0]!;
      assert.deepEqual(check.body, {
        name: GATE_CHECK_NAME, head_sha: group.candidate_sha, external_id: check.key, status: "completed", conclusion: "success",
      });
      assert.match(check.key!, publicQueueId);
      assert.notEqual(check.key, db.listOutboxInState(f.conn, "unknown").find(({ kind }) => kind === "merge")?.dedupe_key);
      assert.notEqual(check.key, enqueueId);
      http.confirm(landing === "matching" ? group : { ...group, candidate_sha: "e".repeat(40) });
      await f.tick();
      assert.equal(f.stage(), "done");
      assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, landing === "matching" ? 1 : 0);
      assert.equal(f.needs("merge_conflict").length, landing === "matching" ? 0 : 1);
      assert.equal(http.puts.length, 0);
      assert.equal(http.checks.length, 1);
    });
  }
});

test("offline queue uses stable opaque IDs on both write paths, including after reconnect", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "queue-correlation-fixture-"));
  const databasePath = join(directory, "app.db");
  const http = new OfflineGitHub();
  const group = http.state.candidate(1);
  const signal = new AbortController().signal;
  const internalKey = "merge:synthetic-private-installation:42";
  let active = false;
  let checkedFor: string | undefined;
  const checks: MergeQueueChecks = {
    checkName: GATE_CHECK_NAME,
    observe: async () => active ? group : null,
    proveAbsent: async (_repo, _candidate, id) => { checkedFor = id; return true; },
  };
  let database = db.openDatabase(databasePath);
  t.after(() => {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const connector = () => createFixtureQueue((use) => use(TEST_BEARER), http.options, checks, database);
  const before = connector();
  assert.deepEqual(await before.lookup(OFFLINE_REPO, group, internalKey, signal),
    { state: "unknown", observed_head: OPEN_HEAD });
  assert.equal(checkedFor, undefined);
  assert.equal(db.one<{ count: number }>(database, "SELECT count(*) AS count FROM queue_public_correlation")?.count, 0);
  assert.equal((await before.enqueue(OFFLINE_REPO, group, internalKey, signal, () => true)).state, "pending");
  active = true;
  assert.equal((await before.merge(OFFLINE_REPO, group, internalKey, signal, () => true)).state, "pending");
  const firstEnqueue = http.graph[0]!.key!;
  const firstCheck = http.checks[0]!.key!;
  assert.match(firstEnqueue, publicQueueId);
  assert.match(firstCheck, publicQueueId);
  assert.notEqual(firstEnqueue, firstCheck);
  assert.notEqual(reserveQueuePublicId(database, REPO_ID + 1, "check", internalKey), firstCheck);
  assert.throws(() => db.transaction(database, () => reserveQueuePublicId(database, REPO_ID, "check", internalKey)),
    /committed before dispatch/);
  database.close();
  database = db.openDatabase(databasePath);
  const afterRestart = connector();
  assert.deepEqual(await afterRestart.lookup(OFFLINE_REPO, group, internalKey, signal),
    { state: "absent", observed_head: OPEN_HEAD });
  assert.equal(checkedFor, firstCheck);
  assert.equal((await afterRestart.merge(OFFLINE_REPO, group, internalKey, signal, () => true)).state, "pending");
  active = false;
  assert.equal((await afterRestart.enqueue(OFFLINE_REPO, group, internalKey, signal, () => true)).state, "pending");
  assert.deepEqual(http.graph.map(({ key }) => key), [firstEnqueue, firstEnqueue]);
  assert.deepEqual(http.checks.map(({ key }) => key), [firstCheck, firstCheck]);
  assert.doesNotMatch(JSON.stringify([...http.graph, ...http.checks]), /synthetic-private-installation/);
});

test("offline queue reports a definitive refusal without sending when the public ID store is unavailable", async () => {
  const http = new OfflineGitHub();
  const group = http.state.candidate(1);
  const database = db.openDatabase(":memory:");
  let active = false;
  const admission = createFixtureQueue((use) => use(TEST_BEARER), http.options, {
    checkName: GATE_CHECK_NAME, observe: async () => active ? group : null,
  }, database);
  database.close();
  const { signal } = new AbortController();
  assert.equal((await admission.enqueue(OFFLINE_REPO, group, "private", signal, () => true)).state, "absent");
  active = true;
  assert.equal((await admission.merge(OFFLINE_REPO, group, "private", signal, () => true)).state, "absent");
  assert.equal(http.graph.length + http.checks.length, 0);
});

test("offline G1 actual app wiring uses its stored credential and gates a detached checkout",
  { skip: gateSandboxUnavailable }, async (t) => {
    const local = await gateFixture(t, "process.exit(0);");
    const http = new OfflineGitHub();
    http.state.candidates.set(JSON.stringify([1, H1, "main", B1]), local.attempt.candidate_sha);
    const candidate = http.state.candidate(1);
    http.commits.set(candidate.candidate_sha, http.commit(candidate, {
      tree: { sha: local.git("rev-parse", `${candidate.candidate_sha}^{tree}`) },
    }));
    const f = setup(t);
    f.approve(1);
    const admin = session(f.conn, "test-admin", "admin", f.clock.now());
    const app = createApp(f.conn, {
      origins: [ORIGIN], now: f.clock.now,
      engine: { ...f.engineOptions(false), taskSource: conditionalPullSource(() => H1, []) },
      masterKeys: { current: 1, versions: new Map([[1, Buffer.alloc(32, 7)]]) },
      githubCorePipeline: (bearer) => ({
        github: createRestAdmissionForFixture(bearer, http.options), runner: local.runner(5_000), gateTimeoutMs: 10_000,
      }),
    });
    try {
      const stored = await dispatch(app.handler, "/api/settings/command", { ...admin, method: "POST", body: {
        command: "key.replace", connectionId: "github", key: "token", value: TEST_BEARER,
      } });
      assert.equal(stored.statusCode, 202);
      await app.start();
      const deadline = Date.now() + 6_000;
      while (f.stage() !== "done" && Date.now() < deadline) {
        await delay(15);
        await f.tick();
      }
      assert.equal(f.stage(), "done");
      assert.equal(http.puts.length, 1);
      assert.equal(http.puts[0]?.authorization, `Bearer ${TEST_BEARER}`);
      assert.equal(f.attempts()[0]?.candidate_sha, local.attempt.candidate_sha);
      assert.equal(f.attempts()[0]?.state, "passed");
      assert.equal(local.git("rev-parse", "HEAD"), local.tip);
      assert.deepEqual(f.errors, []);
    } finally {
      await app.close();
    }
  });

test("offline M4 authoritative absence permits retry while the same queue group stays active", async (t) => {
  const http = new OfflineGitHub();
  const group = http.state.candidate(1);
  const passKeys: string[] = [];
  http.beforeCheck = (_sha, key) => {
    passKeys.push(key!);
    if (passKeys.length === 1) return Response.json({}, { status: 503 });
    http.confirm(group);
  };
  let absent = false;
  const admission = createQueueAdmissionForFixture((use) => use(TEST_BEARER), http.options, {
    checkName: GATE_CHECK_NAME,
    observe: async () => group,
    proveAbsent: async (_repo, candidate, key) =>
      absent && candidate.candidate_sha === group.candidate_sha && key === passKeys[0],
  });
  const f = setup(t, { admission });
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  await f.tick();
  await f.tick();
  assert.equal(passKeys.length, 1);
  absent = true;
  for (let tick = 0; tick < 4; tick++) await f.tick();
  assert.deepEqual(passKeys, [passKeys[0], passKeys[0]]);
  assert.equal(f.stage(), "done");
  assert.equal(f.attempts().length, 1);
});

test("offline G2 a head witnessed before a REST commit lookup times out voids the old approval", async (t) => {
  const http = new OfflineGitHub();
  const landing = { ...http.state.candidate(1), head_sha: H2, candidate_sha: "f".repeat(40) };
  http.state.merged.set(1, landing);
  let reads = 0;
  const admission = createRestAdmissionForFixture((use) => use(TEST_BEARER), {
    ...http.options,
    fetch: (url, init) => {
      if (String(url).endsWith(`/git/commits/${landing.candidate_sha}`)) {
        reads++;
        return new Promise<Response>(() => {});
      }
      return http.fetch(url, init);
    },
  });
  const f = setup(t, { admission });
  f.approve(1);
  await f.start();
  assert.equal(reads, 1);

  await f.tick(100);
  http.state.merged.delete(1);
  await f.tick();
  if (f.runner.jobs.length > 0) f.runner.pass(0);
  await f.tick();
  await f.tick();

  assert.equal(http.puts.length, 0);
  assert.equal(f.stage(), "review");
  assert.equal(f.attempts().length, 0);
  assert.deepEqual(f.errors, []);
});

test("offline G2 a head witnessed before a queue lookup times out voids the old approval", async (t) => {
  const http = new OfflineGitHub();
  const group = http.state.candidate(1);
  const observed: string[] = [];
  const admission = createQueueAdmissionForFixture((use) => use(TEST_BEARER), http.options, {
    checkName: GATE_CHECK_NAME,
    observe: async (_repo, target) => {
      observed.push(target.head_sha);
      if (target.head_sha === H2) return new Promise<MergeCandidate | null>(() => {});
      return group;
    },
  });
  const f = setup(t, { admission });
  f.approve(1);
  http.state.heads.set(1, H2);
  await f.start();
  assert.deepEqual(observed, [H2]);
  const headWhileWaiting = db.getCard(f.conn, 1)?.head_sha;

  await f.tick(100);
  http.state.heads.set(1, H1);
  await f.tick();
  if (f.runner.jobs.length > 0) f.runner.pass(0);
  await f.tick();
  await f.tick();

  assert.equal(http.checks.length, 0, "a head round trip cannot publish a successful check on the old approval");
  assert.equal(headWhileWaiting, H2, "the observed head is stored before the group lookup completes");
  assert.equal(f.stage(), "review");
  assert.equal(f.attempts().length, 0);
  assert.deepEqual(f.errors, []);
});

test("offline M2 queue protection discards a rebuilt group and forces a fresh pass", async (t) => {
  const http = new OfflineGitHub();
  let active = { ...http.state.candidate(1), candidate_sha: "d".repeat(40) };
  const old = active;
  const passed: string[] = [];
  http.beforeCheck = (sha) => {
    passed.push(sha);
    if (sha === old.candidate_sha) {
      // Protection rebuilds the group after the adapter's last read and accepts the check only on the old SHA.
      http.state.bases.set("main", B2);
      http.state.branches.set(1, "release");
      active = { ...http.state.candidate(1), candidate_sha: "e".repeat(40) };
    } else if (sha === active.candidate_sha) {
      http.confirm(active);
    }
  };
  let authoritativeRemoval = false;
  const admission = createQueueAdmissionForFixture((use) => use(TEST_BEARER), http.options, {
    checkName: GATE_CHECK_NAME,
    observe: async () => active,
    proveAbsent: async (_repo, candidate) => authoritativeRemoval && candidate.candidate_sha === old.candidate_sha,
  });
  const f = setup(t, { admission });
  f.approve(1);
  await f.start();
  assert.equal(f.attempts()[0]?.candidate_sha, old.candidate_sha);
  f.runner.pass(0);
  await f.tick();
  await f.tick();
  await f.tick();
  assert.deepEqual(passed, [old.candidate_sha]);
  assert.equal(http.state.merged.size, 0);
  assert.equal(f.attempts().length, 1);
  assert.equal(db.listOutboxInState(f.conn, "unknown").filter(({ kind }) => kind === "merge").length, 1);
  authoritativeRemoval = true;
  for (let tick = 0; tick < 4; tick++) await f.tick();
  assert.equal(f.attempts()[1]?.target_branch, "release");
  assert.equal(f.attempts()[1]?.candidate_sha, active.candidate_sha);
  assert.equal(passed.length, 1);
  f.runner.pass(1);
  for (let tick = 0; tick < 4; tick++) await f.tick();
  assert.deepEqual(passed, [old.candidate_sha, active.candidate_sha]);
  assert.equal(f.stage(), "done");
  assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, 1);
});

test("offline coordinator shutdown waits for the aborted gate to release its resources", async (t) => {
  const { f } = restFixture(t);
  let finish!: () => void;
  const cleanup = new Promise<void>((resolve) => { finish = resolve; });
  const run = f.runner.run;
  f.runner.run = async (...args) => {
    const result = await run(...args);
    await cleanup;
    return result;
  };
  f.approve(1);
  await f.start();
  let stopped = false;
  const stopping = f.loop.stop().then(() => { stopped = true; });
  try {
    await drain();
    assert.equal(f.runner.jobs[0]?.signal.aborted, true);
    assert.equal(stopped, false);
  } finally {
    finish();
    await stopping;
  }
  assert.equal(stopped, true);
});

test("offline REST records a different landing as external when a base update beats the head-only guard", async (t) => {
  const { f, http } = restFixture(t);
  f.approve(1);
  await f.start();
  f.runner.pass(0);
  http.beforePut = () => { http.state.bases.set("main", B2); };
  await f.tick();
  await f.tick();
  assert.equal(http.puts.length, 1);
  assert.equal(f.stage(), "done");
  assert.equal(db.one<{ gated: number }>(f.conn, "SELECT gated FROM merge_observation")?.gated, 0);
  assert.equal(f.needs("merge_conflict").length, 1);
});
