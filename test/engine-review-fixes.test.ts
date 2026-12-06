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
import { DbMirror } from "./support/engine-db.ts";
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
}

function openNeeds(w: World, cardId: Id, kind?: string) {
  return [...w.needs.values()].filter((n) => n.card_id === cardId && n.resolved_at === null && (kind === undefined || n.kind === kind));
}

function decide(w: World, cardId: Id, kind: string, option: string): void {
  const need = openNeeds(w, cardId, kind)[0];
  assert.ok(need !== undefined, `card ${cardId} has no open ${kind}`);
  w.deliver({ type: "OwnerDecision", need_id: need.id, option, user_id: null });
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
  w.deliver({ type: "TaskChanged", card_id: 1, closed: true });
  assert.equal(w.cards.get(1)!.stage, "dropped");
  const first = openNeeds(w, 3, "blocked");
  assert.equal(first.length, 1);
  assert.deepEqual(first[0]!.dependency_ids, [1]);
  decide(w, 3, "blocked", "remove_dependency");
  // Card 2 is dropped later: card 3 asks again, about card 2 only, and gets no work meanwhile.
  w.deliver({ type: "TaskChanged", card_id: 2, closed: true });
  const second = openNeeds(w, 3, "blocked");
  assert.equal(second.length, 1);
  assert.deepEqual(second[0]!.dependency_ids, [2]);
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

test("E14: reviews of an older commit do not reset the count of review tries", () => {
  const { w } = world();
  start(w, 1);
  report(w, 1, { pr_number: 101, head_sha: HEAD_A, summary: "done" });
  w.pass();
  for (let i = 0; i < 6 && openNeeds(w, 1).length === 0; i++) {
    start(w, 1);
    report(w, 1, { verdict: "approve", reviewed_sha: HEAD_B, findings: [] });
    w.pass();
    checkState(w);
  }
  const reviews = [...w.runs.values()].filter((r) => r.card_id === 1 && r.kind === "review");
  assert.equal(reviews.length, w.policy.max_attempts.review);
  assert.ok(reviews.every((r) => r.state === "succeeded" && r.error_class === "stale_commit"));
  assert.equal(openNeeds(w, 1, "attempts_used").length, 1);
});

test("E14: an owner grant counts only for the kind and step it was given in", () => {
  const policy: Policy = { ...defaultPolicy("test"), max_attempts: { work: 1, review: 1, fix: 1 } };
  const { w } = world(1, 1, policy);
  w.deliver({ type: "StartSending", run_id: openRun(w, 1).id });
  w.deliver({ type: "StartRefused", run_id: openRun(w, 1).id, error_class: "permanent" });
  assert.equal(openNeeds(w, 1, "run_failed")[0]!.run_kind, "work");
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

test("E10/E13: without a pull request, task closed then merged ends dropped; merged then closed ends done", () => {
  const facts: Record<string, Fact> = {
    closed: { type: "TaskChanged", card_id: 1, closed: true },
    merged: { type: "PullRequestObserved", card_id: 1, number: 101, state: "merged", head_sha: HEAD_A },
  };
  for (const [order, expected] of [[["closed", "merged"], "dropped"], [["merged", "closed"], "done"]] as const) {
    const { w } = world();
    assert.equal(w.cards.get(1)!.pr_number, null);
    for (const f of order) w.deliver(facts[f]!);
    assert.equal(w.cards.get(1)!.stage, expected, order.join(" then "));
  }
  // With a pull request both orders end done (E10).
  for (const order of [["closed", "merged"], ["merged", "closed"]]) {
    const { w } = world();
    start(w, 1);
    report(w, 1, { pr_number: 101, head_sha: HEAD_A, summary: "done" });
    for (const f of order) w.deliver(facts[f]!);
    assert.equal(w.cards.get(1)!.stage, "done", order.join(" then "));
  }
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

test("pr_closed / continue_new_pr frees the number, keeps head and stage; the replacement attaches when observed", () => {
  const { w } = world();
  toMerge(w, 1, HEAD_A);
  w.deliver({ type: "PullRequestObserved", card_id: 1, number: 101, state: "closed", head_sha: HEAD_A });
  decide(w, 1, "pr_closed", "continue_new_pr");
  let card = w.cards.get(1)!;
  assert.equal(card.pr_number, null);
  assert.equal(card.head_sha, HEAD_A);
  assert.equal(card.stage, "merge", "E13 allows no move back to working");
  // A replacement from the same branch keeps the approval; one at a new head voids it (E17).
  w.deliver({ type: "PullRequestObserved", card_id: 1, number: 202, state: "open", head_sha: HEAD_B });
  card = w.cards.get(1)!;
  assert.equal(card.pr_number, 202);
  assert.equal(card.stage, "review");
  w.pass();
  assert.equal(openRun(w, 1).kind, "review");
  checkState(w);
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
