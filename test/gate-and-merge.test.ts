import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import * as db from "../src/db/index.ts";
import { updateCardTaskPullRequest, updateProjectTaskCursor } from "../src/db/task-source.ts";
import { gateOutcome, type GateAttempt, type GateResult, type MergeCandidate } from "../src/engine/gate.ts";
import { EngineLoop, type Clock, type GateRunner, type GitHubAdmission, type LoopOptions } from "../src/loop/index.ts";
import type { NowSnapshot } from "../src/now/contract.ts";
import { personalizeSnapshot } from "../src/now/projection.ts";
import { FakeAgentRuntime } from "../src/runtime/fake.ts";
import { createApp } from "../src/server/app.ts";
import { readBoardRows } from "../src/server/board-rows.ts";
import { decide } from "../src/server/now-commands.ts";
import { readNow } from "../src/server/now-view.ts";
import { CONNECTIONS } from "../src/server/settings-data.ts";
import { storedTaskSource } from "../src/server/task-source.ts";
import { GitHubTaskSource } from "../src/task-source/github.ts";
import type { ApprovalPublication, TaskSourceBatch } from "../src/task-source/source.ts";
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

async function drain(): Promise<void> {
  for (let step = 0; step < 100; step++) await Promise.resolve();
}

function setup(t: TestContext, opts: {
  cards?: number; parallelLimit?: number; file?: boolean; safetyIntervalMs?: number;
  checkpoint?: LoopOptions["checkpoint"];
  runtime?: LoopOptions["runtime"];
  reviewPublication?: LoopOptions["reviewPublication"];
  taskSource?: LoopOptions["taskSource"] | ((conn: db.Db) => LoopOptions["taskSource"]);
} = {}) {
  const folder = opts.file ? mkdtempSync(join(tmpdir(), "gate-db-")) : undefined;
  const file = folder ? join(folder, "test.sqlite") : ":memory:";
  const clock = new ManualClock();
  const github = new GitHubDouble();
  const runner = new GateDouble();
  const errors: unknown[] = [];
  let conn = db.openDatabase(file, { now: clock.now });
  const project = db.insertProject(conn, { name: "Example", repo: "example/tasks" }, clock.now());
  const batch = db.insertBatch(conn, { project_id: project, name: "Batch", parallel_limit: opts.parallelLimit ?? 2 }, clock.now());
  const user = db.insertUser(conn, "owner", clock.now());
  for (let n = 1; n <= (opts.cards ?? 1); n++) {
    const card = db.insertCard(conn, { project_id: project, source_key: `${n}`, title: `Task ${n}`,
      url: `https://github.com/example/tasks/issues/${n}` }, clock.now(), "test");
    db.addCardToBatch(conn, { batch_id: batch, card_id: card, position: n }, clock.now());
    db.setCardStage(conn, card, { stage: "review", waiting_on: "agent", at: clock.now(), actor: "test" });
    db.setCardPullRequest(conn, card, { pr_number: n, head_sha: github.heads.get(n)! });
    updateCardTaskPullRequest(conn, card, JSON.stringify([n, "open", github.heads.get(n)!]));
  }
  db.setBatchState(conn, batch, "running", clock.now());
  function engineOptions(withPipeline = true): Omit<LoopOptions, "db"> {
    const taskSource = typeof opts.taskSource === "function" ? opts.taskSource(conn) : opts.taskSource;
    return { clock, runtime: opts.runtime ?? new FakeAgentRuntime(), retryBaseMs: 10, safetyIntervalMs: opts.safetyIntervalMs ?? 1_000,
      portTimeoutMs: 100, corePipeline: withPipeline ? { github, runner, gateTimeoutMs: 90, waitTimeoutMs: 50 } : undefined,
      checkpoint: opts.checkpoint, taskSource, reviewPublication: opts.reviewPublication,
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
        conn = db.openDatabase(file, { now: clock.now });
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
        assert.equal(f.runner.jobs.length, 1, "settlement preserves the owner action after the deadline");
        f.decide("gate_failed", "retry_gate");
        await f.tick();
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
      f.decide("gate_failed", "retry_gate");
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
