// Focused tests for the findings of the first independent review of the engine core (one test per finding).
// Each drives the in-memory world of test/support/engine-world.ts, and where the database matters (E20) the
// changes are written to a real in-memory database of task 3.

import assert from "node:assert/strict";
import test from "node:test";
import {
  apply,
  assign,
  defaultPolicy,
  launchKey,
  want,
  type BatchLoad,
  type Fact,
  type Id,
  type Policy,
  type RunInfo,
  type SlotInfo,
  type Want,
} from "../src/engine/index.ts";
import { allowedTries } from "../src/engine/want.ts";
import { makeCard, makePolicy, makeRun, makeView } from "./engine-rules/support/contract.ts";
import { cardViewFromDb, DbMirror } from "./support/engine-db.ts";
import { checkState } from "./support/engine-rules.ts";
import { isOpenState, sha, World } from "./support/engine-world.ts";

const HEAD_A = sha(0xa);
const HEAD_B = sha(0xb);

function openRun(w: World, cardId: Id): RunInfo {
  const run = [...w.runs.values()].find((r) => r.card_id === cardId && isOpenState(r.state));
  assert.ok(run !== undefined, `card ${cardId} has no open run`);
  return run;
}

/** The card's open run goes from reserved to running. */
function start(w: World, cardId: Id): RunInfo {
  const run = openRun(w, cardId);
  w.deliver({ type: "StartSending", run_id: run.id });
  w.deliver({ type: "StartConfirmed", run_id: run.id, external_ref: `agent-${run.id}` });
  return w.runs.get(run.id)!;
}

function report(w: World, cardId: Id, result: unknown): void {
  const { launch_key } = openRun(w, cardId);
  w.deliver({ type: "RunReported", card_id: cardId, launch_key, result });
  const card = w.cards.get(cardId)!;
  if (card.stage === "working" && card.publication_run_id != null) {
    const work = result as { pr_number: number; head_sha: string };
    w.deliver({ type: "PullRequestObserved", card_id: cardId, number: work.pr_number, state: "open", head_sha: work.head_sha });
  }
}

function openNeeds(w: World, cardId: Id, kind?: string) {
  return [...w.needs.values()].filter((n) => n.card_id === cardId && n.resolved_at === null && (kind === undefined || n.kind === kind));
}

function decide(w: World, cardId: Id, kind: string, option: string): void {
  const need = openNeeds(w, cardId, kind)[0];
  assert.ok(need !== undefined, `card ${cardId} has no open ${kind}`);
  const card = w.cards.get(cardId)!;
  const pull_request = option === "continue_new_pr" ? { number: card.pr_number, headSha: card.head_sha } : undefined;
  w.deliver({ type: "OwnerDecision", need_id: need.id, option, pull_request, user_id: null });
}

/** The task of a card with work in flight is closed and the owner drops it. */
function drop(w: World, cardId: Id): void {
  w.deliver({ type: "TaskChanged", card_id: cardId, closed: true });
  decide(w, cardId, "task_closed", "drop");
}

/** One project, two servers (worker + reviewer each), `cards` cards in one running batch. */
function world(cards = 1, limit = 1, policy: Policy = defaultPolicy("test"), mirror: DbMirror | null = null): { w: World; b: Id; p: Id } {
  const w = new World(policy);
  w.mirror = mirror;
  const p = w.addProject();
  w.addHost("host-a", ["worker", "reviewer"]);
  w.addHost("host-b", ["worker", "reviewer"]);
  const b = w.addBatch(p, limit);
  for (let i = 0; i < cards; i++) w.addMember(b, w.addCard(p));
  w.deliver({ type: "BatchCommand", batch_id: b, command: "start" });
  w.pass();
  return { w, b, p };
}

/** Drives the card from up_next through work and an approved review to merge, at head `head`. */
function toMerge(w: World, cardId: Id, head = HEAD_A): void {
  start(w, cardId);
  report(w, cardId, { pr_number: 100 + cardId, head_sha: head, summary: "done" });
  w.pass();
  start(w, cardId);
  report(w, cardId, { verdict: "approve", reviewed_sha: head, findings: [] });
  w.pass();
  assert.equal(w.cards.get(cardId)!.stage, "merge");
}

// 1. E6 -------------------------------------------------------------------------------------------------------

test("E6: a card whose run awaits its cancel cannot join another running batch (card_has_open_run)", () => {
  const w = new World(defaultPolicy("test"));
  const p = w.addProject();
  w.addHost("host-a", ["worker", "worker", "reviewer"]);
  const a = w.addBatch(p, 1);
  const bb = w.addBatch(p, 1);
  const c1 = w.addCard(p);
  const c2 = w.addCard(p);
  w.addMember(a, c1);
  w.addMember(bb, c2);
  w.deliver({ type: "BatchCommand", batch_id: a, command: "start" });
  w.deliver({ type: "BatchCommand", batch_id: bb, command: "start" });
  w.pass();
  start(w, c1);
  start(w, c2);
  // Stopping batch A removes card 1 while its run waits for the cancel to land.
  w.deliver({ type: "BatchCommand", batch_id: a, command: "stop" });
  assert.ok(isOpenState(openRun(w, c1).state));
  const result = w.deliver({ type: "BatchCommand", batch_id: bb, command: "add", card_id: c1 });
  assert.equal(result.reason, "card_has_open_run");
  assert.equal(w.openRunsOfBatch(bb).length, 1, "batch B keeps one open run under its limit of 1");
  checkState(w);
  // Once the cancel is confirmed, the card may join.
  w.deliver({ type: "CancelConfirmed", run_id: openRun(w, c1).id });
  assert.equal(w.deliver({ type: "BatchCommand", batch_id: bb, command: "add", card_id: c1 }).reason, "applied");
});

// 2. E9 -------------------------------------------------------------------------------------------------------

test("E9: an idle observation replayed after a newer one changes nothing (the run stays running)", () => {
  const { w } = world();
  const run = start(w, 1);
  w.deliver({ type: "RunObserved", run_id: run.id, observation_id: "obs-A", status: "idle" });
  assert.equal(w.runs.get(run.id)!.nudges, 1);
  w.deliver({ type: "RunObserved", run_id: run.id, observation_id: "obs-B", status: "active" });
  const replay = w.deliver({ type: "RunObserved", run_id: run.id, observation_id: "obs-A", status: "idle" });
  assert.equal(replay.reason, "duplicate");
  assert.equal(w.runs.get(run.id)!.state, "running");
  // A new idle observation still closes it after the one reminder.
  w.deliver({ type: "RunObserved", run_id: run.id, observation_id: "obs-C", status: "idle" });
  assert.equal(w.runs.get(run.id)!.error_class, "no_report");
});

// 3. E17 ------------------------------------------------------------------------------------------------------

test("E17: a pull request closed at a new head voids the approval; reopening resolves pr_closed", () => {
  const { w } = world();
  toMerge(w, 1, HEAD_A);
  w.deliver({ type: "PullRequestObserved", card_id: 1, number: 101, state: "closed", head_sha: HEAD_B });
  const card = w.cards.get(1)!;
  assert.equal(card.stage, "review", "the approval was for head A");
  assert.equal(card.head_sha, HEAD_B);
  assert.equal(openNeeds(w, 1, "ready_to_merge").length, 0);
  assert.equal(openNeeds(w, 1, "pr_closed").length, 1);
  // Reopened at head B: the entry closes, and the card wants a review of head B.
  w.deliver({ type: "PullRequestObserved", card_id: 1, number: 101, state: "open", head_sha: HEAD_B });
  assert.equal(openNeeds(w, 1).length, 0);
  assert.equal(w.cards.get(1)!.hold, "none");
  assert.equal(want(w.cardView(1), w.policy).need, "review");
  checkState(w);
});

// 4. E4 -------------------------------------------------------------------------------------------------------

test("E4: removing one dropped dependency does not waive a dependency dropped later", () => {
  const { w } = world(3, 3);
  w.addDependency(3, 1);
  w.addDependency(3, 2);
  drop(w, 1);
  assert.equal(w.cards.get(1)!.stage, "dropped");
  const waived = (dep: Id) => w.deps.find((d) => d.card_id === 3 && d.depends_on === dep)!.waived === true;
  assert.equal(openNeeds(w, 3, "blocked").length, 1);
  decide(w, 3, "blocked", "remove_dependency");
  assert.deepEqual([waived(1), waived(2)], [true, false], "the waiver is stored on the dependency it covers");
  // Card 2 is dropped later: card 3 asks again, about card 2 only, and gets no work meanwhile.
  drop(w, 2);
  assert.equal(openNeeds(w, 3, "blocked").length, 1);
  assert.equal(waived(2), false);
  w.pass();
  assert.ok(![...w.runs.values()].some((r) => r.card_id === 3), "card 3 was granted work with a dropped dependency");
  decide(w, 3, "blocked", "remove_dependency");
  w.pass();
  assert.equal(openRun(w, 3).kind, "work");
});

// 5. E20 ------------------------------------------------------------------------------------------------------

test("E20: a pull request number another card has is refused without a database error", () => {
  const db = new DbMirror();
  const { w } = world(2, 2, defaultPolicy(db.installationId()), db);
  start(w, 1);
  report(w, 1, { pr_number: 101, head_sha: HEAD_A, summary: "done" });
  // Card 2's work reports the same number: the run fails with pr_conflict and the owner decides.
  start(w, 2);
  report(w, 2, { pr_number: 101, head_sha: HEAD_B, summary: "done" });
  const run2 = [...w.runs.values()].filter((r) => r.card_id === 2).at(-1)!;
  assert.equal(run2.state, "failed");
  assert.equal(run2.error_class, "pr_conflict");
  assert.equal(w.cards.get(2)!.pr_number, null);
  assert.equal(openNeeds(w, 2, "run_failed").length, 1);
  // The task source reports PR 101 for card 2: nothing changes.
  const observed = w.deliver({ type: "PullRequestObserved", card_id: 2, number: 101, state: "open", head_sha: HEAD_B });
  assert.equal(observed.reason, "pr_conflict");
  assert.equal(w.cards.get(2)!.pr_number, null);
  db.compare(w);
});

// 6. E14 ------------------------------------------------------------------------------------------------------

test("E14: stale review verdicts preserve the budget and genuine failures still exhaust it", () => {
  const { w } = world();
  start(w, 1);
  report(w, 1, { pr_number: 101, head_sha: HEAD_A, summary: "done" });
  w.pass();
  for (const head of [HEAD_B, sha(0xc)]) {
    const review = start(w, 1);
    w.deliver({ type: "PullRequestObserved", card_id: 1, number: 101, state: "open", head_sha: head });
    report(w, 1, { verdict: "approve", reviewed_sha: review.base_sha, findings: [] });
    w.pass();
    checkState(w);
  }
  const reviews = [...w.runs.values()].filter((r) => r.card_id === 1 && r.kind === "review");
  assert.equal(reviews.length, 3, "two stale verdicts leave the next review eligible");
  assert.ok(reviews.slice(0, -1).every((r) => r.state === "succeeded" && r.error_class === "stale_commit"));
  assert.equal(openNeeds(w, 1, "attempts_used").length, 0);
  for (let i = 0; i < w.policy.max_attempts.review; i++) {
    const review = openRun(w, 1);
    w.deliver({ type: "StartSending", run_id: review.id });
    w.deliver({ type: "StartRefused", run_id: review.id, error_class: "transient" });
    w.pass();
  }
  assert.equal(openNeeds(w, 1, "attempts_used").length, 1);
});

test("E14: an owner grant counts only for the kind and step it was given in", () => {
  const policy: Policy = { ...defaultPolicy("test"), max_attempts: { work: 1, review: 1, fix: 1 } };
  const { w } = world(1, 1, policy);
  w.deliver({ type: "StartSending", run_id: openRun(w, 1).id });
  w.deliver({ type: "StartRefused", run_id: openRun(w, 1).id, error_class: "permanent" });
  const refused = [...w.runs.values()].find((r) => r.card_id === 1)!;
  assert.equal(openNeeds(w, 1, "run_failed")[0]!.run_id, refused.id, "the entry names the run it is about");
  decide(w, 1, "run_failed", "retry");
  w.pass();
  start(w, 1);
  report(w, 1, { pr_number: 101, head_sha: HEAD_A, summary: "done" });
  w.pass();
  // The review's start is refused for a passing reason: the work retry granted earlier allows no second review.
  w.deliver({ type: "StartSending", run_id: openRun(w, 1).id });
  w.deliver({ type: "StartRefused", run_id: openRun(w, 1).id, error_class: "transient" });
  w.pass();
  assert.equal([...w.runs.values()].filter((r) => r.kind === "review").length, 1);
  assert.equal(openNeeds(w, 1, "attempts_used").length, 1);
});

test("E14: an owner grant for a review in an earlier step allows no extra review in a later one", () => {
  const policy: Policy = { ...defaultPolicy("test"), max_attempts: { work: 1, review: 1, fix: 1 } };
  const { w } = world(1, 1, policy);
  start(w, 1);
  report(w, 1, { pr_number: 101, head_sha: HEAD_A, summary: "done" });
  w.pass();
  // Review step 1: the first review fails, the owner grants a retry, the retry approves.
  w.deliver({ type: "StartSending", run_id: openRun(w, 1).id });
  w.deliver({ type: "StartRefused", run_id: openRun(w, 1).id, error_class: "permanent" });
  decide(w, 1, "run_failed", "retry");
  w.pass();
  start(w, 1);
  report(w, 1, { verdict: "approve", reviewed_sha: HEAD_A, findings: [] });
  // A new head starts review step 2; its first review is refused for a passing reason.
  w.deliver({ type: "PullRequestObserved", card_id: 1, number: 101, state: "open", head_sha: HEAD_B });
  w.pass();
  w.deliver({ type: "StartSending", run_id: openRun(w, 1).id });
  w.deliver({ type: "StartRefused", run_id: openRun(w, 1).id, error_class: "transient" });
  w.pass();
  assert.equal([...w.runs.values()].filter((r) => r.kind === "review").length, 3, "the grant of step 1 allowed a retry in step 2");
  assert.equal(openNeeds(w, 1, "attempts_used").length, 1);
});

// 7. E10 / E13 ------------------------------------------------------------------------------------------------

test("E10: merged and task closed end in done in either order, also with work in flight and no pull request yet", () => {
  const facts: Record<string, Fact> = {
    closed: { type: "TaskChanged", card_id: 1, closed: true },
    merged: { type: "PullRequestObserved", card_id: 1, number: 101, state: "merged", head_sha: HEAD_A },
  };
  for (const order of [["closed", "merged"], ["merged", "closed"]]) {
    // Work in flight, no pull request seen: "task closed" asks the owner instead of dropping (narrow exception).
    const { w } = world();
    assert.equal(w.cards.get(1)!.pr_number, null);
    assert.equal(w.cards.get(1)!.stage, "working");
    for (const f of order) w.deliver(facts[f]!);
    assert.equal(w.cards.get(1)!.stage, "done", order.join(" then "));
    assert.equal(openNeeds(w, 1).length, 0);
    checkState(w);
  }
  for (const order of [["closed", "merged"], ["merged", "closed"]]) {
    // With a known pull request both orders end done.
    const { w } = world();
    start(w, 1);
    report(w, 1, { pr_number: 101, head_sha: HEAD_A, summary: "done" });
    for (const f of order) w.deliver(facts[f]!);
    assert.equal(w.cards.get(1)!.stage, "done", order.join(" then "));
  }
});

test("E10 exception: task closed without a pull request drops a card with nothing in flight, else asks the owner", () => {
  // Nothing in flight (the batch is not started): dropped at once.
  const idle = new World(defaultPolicy("test"));
  const p = idle.addProject();
  idle.addHost("host-a", ["worker", "reviewer"]);
  idle.addMember(idle.addBatch(p, 1), idle.addCard(p));
  idle.deliver({ type: "TaskChanged", card_id: 1, closed: true });
  assert.equal(idle.cards.get(1)!.stage, "dropped");

  // Work in flight: a task_closed entry holds the card; the open run keeps going.
  const { w } = world();
  w.deliver({ type: "TaskChanged", card_id: 1, closed: true });
  assert.equal(w.cards.get(1)!.stage, "working");
  assert.equal(openNeeds(w, 1, "task_closed").length, 1);
  assert.equal(w.cards.get(1)!.hold, "owner");
  assert.equal(w.deliver({ type: "TaskChanged", card_id: 1, closed: true }).reason, "unchanged", "E9");
  // "Wait for the pull request": the entry closes and is not asked again; the reported pull request then decides.
  decide(w, 1, "task_closed", "wait_for_pr");
  assert.equal(w.deliver({ type: "TaskChanged", card_id: 1, closed: true }).reason, "unchanged");
  start(w, 1);
  report(w, 1, { pr_number: 101, head_sha: HEAD_A, summary: "done" });
  assert.equal(w.cards.get(1)!.stage, "review");
  checkState(w);

  // "Drop": dropped, and the open run gets a cancel request.
  const second = world().w;
  second.deliver({ type: "TaskChanged", card_id: 1, closed: true });
  decide(second, 1, "task_closed", "drop");
  assert.equal(second.cards.get(1)!.stage, "dropped");
  assert.equal([...second.runs.values()].filter((r) => isOpenState(r.state)).length, 0, "the reserved run closed");

  // A pull request reported while the entry is open settles it: the pull request decides (E10).
  const third = world().w;
  start(third, 1);
  third.deliver({ type: "TaskChanged", card_id: 1, closed: true });
  report(third, 1, { pr_number: 101, head_sha: HEAD_A, summary: "done" });
  assert.equal(openNeeds(third, 1, "task_closed").length, 0);
  assert.equal(third.cards.get(1)!.stage, "review");
  checkState(third);
});

// 8. E12 ------------------------------------------------------------------------------------------------------

test("E12: a batch waiting only for a slot another batch holds waits on a busy slot, not CannotPlace or BatchStuck", () => {
  const policy = defaultPolicy("test");
  const slots: SlotInfo[] = [
    { id: 1, host_id: 1, host_name: "host-a", host_enabled: true, role: "worker", run_id: 77 },
    { id: 2, host_id: 1, host_name: "host-a", host_enabled: true, role: "reviewer", run_id: null },
  ];
  const plan = { kind: "work" as const, attempt: 1, launch_key: launchKey("test", 1, "work", 1), parent_run_id: null, base_sha: null, agent_host_id: null, agent_ref: null, exclude_host_id: null, avoid_host_id: null, findings: [] };
  const waiting: Want = { card_id: 1, batch_id: 1, position: 0, order_key: 0, need: "work", blocked: null, on: "slot", run: plan };
  const batches: BatchLoad[] = [
    { id: 1, state: "running", parallel_limit: 1, open_runs: 0, unfinished: 1, open_needs: 0 },
    { id: 2, state: "running", parallel_limit: 1, open_runs: 1, unfinished: 1, open_needs: 0 },
  ];
  const busy = assign([waiting], slots, batches, policy);
  assert.deepEqual(busy.grants, []);
  assert.deepEqual(busy.impossible, []);
  assert.deepEqual(busy.stuck, [], "a busy slot is a possible grant: the run holding it has a deadline");
  assert.deepEqual(busy.waits, [{ card_id: 1, reason: "no_free_slot", on: "slot" }]);
  // The same batch with a card waiting for a dependency is stuck.
  const dep: Want = { ...waiting, blocked: "dependency_open", on: "dependency" };
  const stuck = assign([dep], slots, batches, policy);
  assert.deepEqual(stuck.stuck, [{ type: "BatchStuck", batch_id: 1, cards: [{ card_id: 1, reason: "dependency_open" }] }]);
});

// 9. continue_new_pr --------------------------------------------------------------------------------------------

test("pr_closed / continue_new_pr replaces ready_to_merge with awaiting_pr; a replacement at the same head is ready again", () => {
  const { w } = world();
  toMerge(w, 1, HEAD_A);
  w.deliver({ type: "PullRequestObserved", card_id: 1, number: 101, state: "closed", head_sha: HEAD_A });
  decide(w, 1, "pr_closed", "continue_new_pr");
  const card = w.cards.get(1)!;
  assert.equal(card.pr_number, null, "the number is freed");
  assert.equal(card.head_sha, HEAD_A);
  assert.equal(card.stage, "merge", "E13 allows no move back to working");
  assert.deepEqual(openNeeds(w, 1).map((n) => n.kind), ["awaiting_pr"], "no stale ready_to_merge without a pull request");
  assert.equal(card.hold, "owner");
  checkState(w);
  // The task source finds the replacement by the card's head (engine.md section 5) and reports it.
  w.deliver({ type: "PullRequestObserved", card_id: 1, number: 202, state: "open", head_sha: HEAD_A });
  assert.equal(w.cards.get(1)!.pr_number, 202);
  assert.equal(w.cards.get(1)!.stage, "merge");
  assert.deepEqual(openNeeds(w, 1).map((n) => n.kind), ["ready_to_merge"]);
  checkState(w);
});

test("pr_closed / continue_new_pr: a replacement at a new head voids the approval and asks for a review", () => {
  const { w } = world();
  toMerge(w, 1, HEAD_A);
  w.deliver({ type: "PullRequestObserved", card_id: 1, number: 101, state: "closed", head_sha: HEAD_A });
  decide(w, 1, "pr_closed", "continue_new_pr");
  w.deliver({ type: "PullRequestObserved", card_id: 1, number: 202, state: "open", head_sha: HEAD_B });
  const card = w.cards.get(1)!;
  assert.equal(card.pr_number, 202);
  assert.equal(card.stage, "review");
  assert.equal(openNeeds(w, 1).length, 0);
  w.pass();
  assert.equal(openRun(w, 1).kind, "review");
  checkState(w);
});

test("continue_new_pr during review waits for the task source to observe a replacement", () => {
  const mirror = new DbMirror();
  const { w } = world(1, 1, defaultPolicy(mirror.installationId()), mirror);
  start(w, 1);
  report(w, 1, { pr_number: 101, head_sha: HEAD_A, summary: "done" });
  w.deliver({ type: "PullRequestObserved", card_id: 1, number: 101, state: "closed", head_sha: HEAD_A });
  decide(w, 1, "pr_closed", "continue_new_pr");
  assert.equal(w.cards.get(1)!.pr_number, null);
  assert.equal(want(w.cardView(1), w.policy).blocked, "pr_unobserved");
  w.pass();
  w.deliver({ type: "PullRequestObserved", card_id: 1, number: 202, state: "open", head_sha: HEAD_A });
  w.pass();
  assert.equal(openRun(w, 1).base_sha, HEAD_A);
  checkState(w);
  mirror.compare(w);
});

// 10. Retry on another server -----------------------------------------------------------------------------------

test("section 4: an automatic retry prefers another server, and falls back to the same one", () => {
  const { w } = world();
  const first = openRun(w, 1);
  w.deliver({ type: "StartSending", run_id: first.id });
  w.deliver({ type: "StartRefused", run_id: first.id, error_class: "transient" });
  w.pass();
  const retry = openRun(w, 1);
  assert.notEqual(retry.id, first.id);
  assert.notEqual(retry.host_id, first.host_id, "the retry went back to the server that refused");
  // With only the same server free, the retry still goes there.
  const v = w.cardView(1);
  const plan = want({ ...v, runs: v.runs.filter((r) => r.id === first.id) }, w.policy).run!;
  assert.equal(plan.avoid_host_id, first.host_id);
  const slots: SlotInfo[] = [{ id: 9, host_id: first.host_id!, host_name: "host-a", host_enabled: true, role: "worker", run_id: null }];
  const wantRetry: Want = { card_id: 1, batch_id: 1, position: 0, order_key: 0, need: "work", blocked: null, on: "slot", run: plan };
  const result = assign([wantRetry], slots, [{ id: 1, state: "running", parallel_limit: 1, open_runs: 0, unfinished: 1, open_needs: 0 }], w.policy);
  assert.equal(result.grants[0]?.host_id, first.host_id);
});

// 11. E18 -----------------------------------------------------------------------------------------------------

test("E18: an unknown run's renewal after a passed deadline does not depend on a clock that went back", () => {
  const { w } = world();
  const run = openRun(w, 1);
  w.deliver({ type: "StartSending", run_id: run.id });
  w.deliver({ type: "StartUnclear", run_id: run.id });
  const deadline = w.runs.get(run.id)!.deadline_at!;
  w.now = deadline;
  w.deliver({ type: "DeadlinePassed", run_id: run.id, deadline_at: deadline });
  assert.equal(openNeeds(w, 1, "start_unclear").length, 1);
  // The next deadline passes, reported with a clock that went back by exactly the unknown timeout.
  const next = w.runs.get(run.id)!.deadline_at!;
  const fact: Fact = { type: "DeadlinePassed", run_id: run.id, deadline_at: next };
  const view = w.cardView(1);
  const back = apply(view, fact, next - w.policy.deadlines.unknown, w.policy);
  const later = apply(view, fact, next + 7_777_777, w.policy);
  assert.equal(back.reason, "applied");
  assert.deepEqual(back.changes.map((c) => c.type), later.changes.map((c) => c.type));
  // The renewed deadline is later than the passed one, so the same fact again is superseded (E9).
  const renewed = back.changes.find((c) => c.type === "run_set");
  assert.ok(renewed !== undefined && renewed.type === "run_set" && renewed.patch.deadline_at! > next);
  w.now = next - w.policy.deadlines.unknown;
  w.deliver(fact);
  assert.equal(w.deliver(fact).reason, "superseded");
});

// Round 2 ---------------------------------------------------------------------------------------------------------
// The loop builds views from tables only (data-model.md rules 21-23). Each test writes the world to a real database
// and decides on the view built from it.

test("H2: a view built from the database recognises an older observation replayed after a newer one (run_observation)", () => {
  const mirror = new DbMirror();
  const { w } = world(1, 1, defaultPolicy(mirror.installationId()), mirror);
  const run = start(w, 1);
  w.deliver({ type: "RunObserved", run_id: run.id, observation_id: "obs-A", status: "idle" });
  w.deliver({ type: "RunObserved", run_id: run.id, observation_id: "obs-B", status: "active" });
  const view = cardViewFromDb(mirror.conn, 1);
  assert.deepEqual(view.runs.find((r) => r.id === run.id)!.observation_ids, ["obs-A", "obs-B"]);
  const replay = apply(view, { type: "RunObserved", run_id: run.id, observation_id: "obs-A", status: "idle" }, w.now, w.policy);
  assert.equal(replay.reason, "duplicate");
  mirror.compare(w);
});

test("H2: a view built from the database knows which dropped dependencies the owner waived (card_dependency.waived_at)", () => {
  const mirror = new DbMirror();
  const { w } = world(3, 2, defaultPolicy(mirror.installationId()), mirror);
  w.addDependency(3, 1);
  w.addDependency(3, 2);
  drop(w, 1);
  decide(w, 3, "blocked", "remove_dependency");
  drop(w, 2);
  let view = cardViewFromDb(mirror.conn, 3);
  assert.deepEqual(view.dependencies.map((d) => [d.card_id, d.waived]), [[1, true], [2, false]]);
  assert.equal(want(view, w.policy).blocked, "owner_decision", "card 2's drop asks again");
  const need = view.needs.find((n) => n.kind === "blocked" && n.resolved_at === null)!;
  w.deliverTo({ type: "OwnerDecision", need_id: need.id, option: "remove_dependency", user_id: null }, view);
  view = cardViewFromDb(mirror.conn, 3);
  assert.deepEqual(view.dependencies.map((d) => [d.card_id, d.waived]), [[1, true], [2, true]]);
  assert.equal(want(view, w.policy).blocked, null, "no open dependency is left");
  mirror.compare(w);
});

test("H2: a second dependency dropped in the same millisecond is not waived with the first (needs_owner.dependency_ids)", () => {
  const mirror = new DbMirror();
  const { w } = world(3, 3, defaultPolicy(mirror.installationId()), mirror);
  w.addDependency(3, 1);
  w.addDependency(3, 2);
  const at = w.now;
  drop(w, 1);
  drop(w, 2);
  assert.equal(w.now, at, "both drops in one millisecond");
  let view = cardViewFromDb(mirror.conn, 3);
  const asked = view.needs.find((n) => n.kind === "blocked" && n.resolved_at === null)!;
  assert.deepEqual(asked.dependency_ids, [1], "the entry names the dependency it asked about");
  w.deliverTo({ type: "OwnerDecision", need_id: asked.id, option: "remove_dependency", user_id: null }, view);
  view = cardViewFromDb(mirror.conn, 3);
  assert.deepEqual(view.dependencies.map((d) => [d.card_id, d.waived]), [[1, true], [2, false]], "only card 1 is waived");
  const again = view.needs.find((n) => n.kind === "blocked" && n.resolved_at === null);
  assert.deepEqual(again?.dependency_ids, [2], "card 2's drop asks again");
  w.pass();
  assert.ok(![...w.runs.values()].some((r) => r.card_id === 3), "card 3 was granted work with a dropped dependency");
  mirror.compare(w);
});

test("H2: a view built from the database scopes an owner grant to its run's kind and step (needs_owner.run_id)", () => {
  const mirror = new DbMirror();
  const policy: Policy = { ...defaultPolicy(mirror.installationId()), max_attempts: { work: 1, review: 1, fix: 1 } };
  const { w } = world(1, 1, policy, mirror);
  const refused = openRun(w, 1);
  w.deliver({ type: "StartSending", run_id: refused.id });
  w.deliver({ type: "StartRefused", run_id: refused.id, error_class: "permanent" });
  decide(w, 1, "run_failed", "retry");
  let view = cardViewFromDb(mirror.conn, 1);
  assert.equal(view.needs.find((n) => n.kind === "run_failed")!.run_id, refused.id);
  assert.deepEqual([allowedTries(view, "work", policy), allowedTries(view, "review", policy)], [2, 1]);
  w.pass();
  start(w, 1);
  report(w, 1, { pr_number: 101, head_sha: HEAD_A, summary: "done" });
  view = cardViewFromDb(mirror.conn, 1);
  assert.equal(allowedTries(view, "work", policy), 1, "the grant belonged to the step that has ended");
  mirror.compare(w);
});

test("M4: a starting run's timeout replayed with the clock at the passed deadline minus the unknown timeout is superseded", () => {
  const { w } = world();
  const run = openRun(w, 1);
  w.deliver({ type: "StartSending", run_id: run.id });
  const deadline = w.runs.get(run.id)!.deadline_at!;
  w.now = deadline - w.policy.deadlines.unknown;
  const fact: Fact = { type: "DeadlinePassed", run_id: run.id, deadline_at: deadline };
  assert.equal(w.deliver(fact).reason, "applied");
  assert.equal(w.runs.get(run.id)!.state, "unknown");
  assert.ok(w.runs.get(run.id)!.deadline_at! > deadline, "the new deadline is after the passed one");
  assert.equal(w.deliver(fact).reason, "superseded");
});

test("M5: a card in working whose dependency is dropped asks the owner (blocked), not only in up_next", () => {
  const { w } = world(2, 2);
  start(w, 2);
  w.deliver({ type: "TaskChanged", card_id: 2, closed: false, dependencies: [{ card_id: 1, stage: "working" }] });
  drop(w, 1);
  assert.equal(w.cards.get(2)!.stage, "working");
  assert.equal(openNeeds(w, 2, "blocked").length, 1);
  assert.equal(w.cards.get(2)!.hold, "owner");
  checkState(w);
});

// Third round: the independent suite's adapter binds owner grants like production does (needs_owner.run_id) ---------

test("M5: the independent-suite adapter counts a grant of the current step, and never revives one of an earlier step", () => {
  const policy = makePolicy();
  const card = makeCard({ stage: "review", prNumber: 7, headSha: "head-1" });
  const run = (id: number, kind: "work" | "review" | "fix", state: "succeeded" | "failed", errorClass: string | null = null) =>
    makeRun({ id, kind, attempt: id, state, errorClass, headSha: "head-1" });
  const firstReviews = [run(1, "work", "succeeded"), run(2, "review", "failed", "errored"), run(3, "review", "failed", "errored")];
  // Two review tries used up and the owner granted one more: it counts in this step.
  const current = want(makeView({ card, runs: firstReviews, extraAttempts: { review: 1 } }), policy);
  assert.equal(current.kind, "run", "the grant of the current step allows a third review");
  // The step moved on (review, then fix) and two more review tries are used up. The old grant was for run 3, but
  // the contract keeps only a count: the adapter cannot tell it from a grant for run 7, and refuses rather than
  // reuse it (before the fix, it allowed a fifth review without asking the owner).
  const later = [...firstReviews, run(4, "review", "succeeded"), run(5, "fix", "succeeded"),
    run(6, "review", "failed", "errored"), run(7, "review", "failed", "errored")];
  assert.throws(() => want(makeView({ card, runs: later, extraAttempts: { review: 1 } }), policy), /engine-notes\.md, D4/);
});

test("M2 (third re-check): a grant is never bound by today's limit; raising it hides no earlier recipient", () => {
  const card = makeCard({ stage: "review", prNumber: 7, headSha: "head-1" });
  const run = (id: number, kind: "work" | "review" | "fix", state: "succeeded" | "failed", errorClass: string | null = null) =>
    makeRun({ id, kind, attempt: id, state, errorClass, headSha: "head-1" });
  // Granted under a limit of one, for review 2 (its only try ran out). The step moved on (review 3, fix 4), and with
  // the limit now two, reviews 5 and 6 used up the new step. The grant has lapsed, but a count does not say so:
  // the adapter refuses (D4) instead of allowing a third review (before the fix, it read today's limit, missed
  // review 2 as the recipient and allowed it).
  const runs = [run(1, "work", "succeeded"), run(2, "review", "failed", "gone"), run(3, "review", "succeeded"),
    run(4, "fix", "succeeded"), run(5, "review", "failed", "errored"), run(6, "review", "failed", "errored")];
  assert.throws(() => want(makeView({ card, runs, extraAttempts: { review: 1 } }), makePolicy({ maxAttempts: 2 })), /engine-notes\.md, D4/);
});

test("M2 (third re-check): every step allows at least one try, so a limit below one cannot stall a card", () => {
  const policy = defaultPolicy("test");
  const { w } = world(1, 1, { ...policy, max_attempts: { ...policy.max_attempts, work: 0 } });
  assert.equal(openRun(w, 1).kind, "work", "the first try of the step is granted");
  assert.equal(openNeeds(w, 1).length, 0);
});

test("E26: the rule-test contract preserves the publication entry run and all four choices", () => {
  const policy = makePolicy();
  const card = makeCard({
    stage: "fix", prNumber: 8, headSha: HEAD_A, publication: { runId: 9, deadlineAt: 100 },
  });
  const run = makeRun({
    id: 9, kind: "fix", state: "succeeded", baseSha: HEAD_A, headSha: HEAD_B, errorClass: "fix_unverified",
    result: { head_sha: HEAD_B, addressed: [] },
  });
  const timeout = apply(makeView({ card, runs: [run] }),
    { kind: "PublicationDeadlinePassed", cardId: card.id, runId: run.id, deadlineAt: 100 }, 100, policy);
  const opening = timeout.changes.find((change) => change.kind === "open_needs_owner")!;
  assert.equal(opening.runId, run.id);
  for (const option of ["check_publication", "rerun_fix", "hold", "review_current_head"] as const) {
    const view = makeView({
      card: { ...card, publication: { runId: run.id, deadlineAt: null }, hold: "owner", holdReason: "fix_not_published" },
      runs: [run],
      openNeedsOwner: [{
        id: 10, cardId: card.id, batchId: null, openedAt: 100, resolvedAt: null, kind: opening.entryKind,
        options: opening.options, recommendedAction: opening.recommendedAction, reason: opening.reason, runId: opening.runId,
      }],
    });
    const result = apply(view, { kind: "OwnerDecision", needsOwnerId: 10, option, pullRequest: { number: 8, headSha: HEAD_A }, userId: 1 }, 110, policy);
    assert.equal(result.reason, "applied", option);
    assert.ok(result.changes.some((change) => change.kind === "resolve_needs_owner" && change.resolution === option));
    if (option === "review_current_head") {
      assert.ok(result.changes.some((change) => change.kind === "move_card_stage" && change.toStage === "review"));
    }
  }
});

test("E23: a publication wait cannot hide a stalled sibling or a wait with no deadline", () => {
  const policy = defaultPolicy("test");
  const batch: BatchLoad = { id: 1, state: "running", parallel_limit: 1, unfinished: 2, open_runs: 0, open_needs: 0 };
  const base: Want = { card_id: 1, batch_id: 1, position: 0, order_key: 0,
    need: "work", run: null, blocked: "work_publication", on: "merge" };
  assert.equal(assign([base], [], [{ ...batch, unfinished: 1 }], policy).stuck.length, 0);
  assert.deepEqual(assign([base, { ...base, card_id: 2, blocked: "dependency_open", on: "dependency" }], [], [batch], policy).stuck[0]?.cards,
    [{ card_id: 2, reason: "dependency_open" }]);
  assert.equal(assign([{ ...base, blocked: "pr_unobserved" }], [], [{ ...batch, unfinished: 1 }], policy).stuck.length, 1);
});

test("E28: the rule-test contract rejects selection A after the observed head moves to B", () => {
  const policy = makePolicy();
  const card = makeCard({
    stage: "fix", prNumber: 8, headSha: "commit-b", publication: { runId: 9, deadlineAt: null },
    hold: "owner", holdReason: "fix_not_published",
  });
  const run = makeRun({
    id: 9, kind: "fix", state: "succeeded", errorClass: "fix_unverified",
    result: { head_sha: HEAD_A, addressed: [] },
  });
  const view = makeView({
    card, runs: [run],
    openNeedsOwner: [{
      id: 10, cardId: card.id, batchId: null, runId: run.id, openedAt: 100, resolvedAt: null,
      kind: "fix_not_published", options: ["review_current_head", "check_publication", "rerun_fix"],
      recommendedAction: "check_publication", reason: "Waiting for the reported fix",
    }],
  });
  for (const option of ["review_current_head", "check_publication", "rerun_fix"] as const) {
    const stale = apply(view, {
      kind: "OwnerDecision", needsOwnerId: 10, userId: 1, option, pullRequest: { number: 8, headSha: "commit-a" },
    }, 110, policy);
    assert.deepEqual(stale, { reason: "pull_request_changed", changes: [] });
  }
  const accepted = apply(view, {
    kind: "OwnerDecision", needsOwnerId: 10, userId: 1, option: "review_current_head", pullRequest: { number: 8, headSha: "commit-b" },
  }, 110, policy);
  assert.ok(accepted.changes.some((change) => change.kind === "move_card_stage" && change.toStage === "review"));
});

test("E31: the rule-test contract refuses head-dependent choices with a null head", () => {
  const policy = makePolicy();
  for (const [kind, option, stage] of [
    ["ready_to_merge", "send_back", "merge"],
    ["pr_closed", "continue_new_pr", "review"],
  ] as const) {
    const card = makeCard({ stage, prNumber: 8, headSha: HEAD_A, observedPr: [8, "missing", null],
      hold: "owner", holdReason: kind });
    const view = makeView({ card, openNeedsOwner: [{
      id: 10, cardId: card.id, batchId: null, kind, reason: "Awaiting a decision", recommendedAction: option,
      options: [option], openedAt: 100, resolvedAt: null,
    }] });
    const refused = apply(view, {
      kind: "OwnerDecision", needsOwnerId: 10, option, userId: 1, pullRequest: { number: 8, headSha: null },
    }, 110, policy);
    assert.deepEqual(refused, { reason: "pull_request_head_unavailable", changes: [] });
  }
});
