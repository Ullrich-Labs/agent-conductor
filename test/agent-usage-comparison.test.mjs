import assert from "node:assert/strict";
import { test } from "node:test";
import { comparisonFacts } from "../scripts/ops/agent-usage/comparison.mjs";

const high = "Example · high";
const medium = "Example · medium";
const setup = (effort, roster = [high, medium]) => JSON.stringify({ model: "Example", effort, roster });

function ticket(number, effort, changes = {}) {
  return {
    number, server: "example-one", repository: "example/tasks", run_id: `run-${number}`,
    setup: setup(effort), compared: 1, risky: 0, status: "completed", size: "small",
    started_at: "2026-02-01T12:00:00Z", repair_count: 0, later_bug_count: 0, ...changes,
  };
}

const link = (row, thread_id = row.run_id) => ({ server: row.server, run_id: row.run_id, thread_id });
const turn = (row, changes = {}) => ({ server: row.server, thread_id: row.run_id, role: "build", time: 100, tokens: 120, ...changes });

function samples(values, { highSize = 10, mediumSize = 10 } = {}) {
  const tickets = [
    ...Array.from({ length: highSize }, (_, index) => ticket(index + 1, "high")),
    ...Array.from({ length: mediumSize }, (_, index) => ticket(index + 51, "medium")),
  ];
  const facts = comparisonFacts(tickets, tickets.map((row) => link(row)),
    tickets.map((row) => turn(row, values(row.number))));
  return facts.comparisons[0];
}

test("reports how many finished tickets are needed, including for a setup with no starts", () => {
  const { sentence, setups } = samples(() => ({}), { highSize: 7, mediumSize: 0 });
  assert.match(sentence, /^Too early to tell \(3 more finished tickets for Example · high, 10 more finished tickets for Example · medium/);
  assert.deepEqual(setups.map(({ started, finished }) => [started, finished]), [[7, 7], [0, 0]]);
});

test("reports no clear difference when middle halves overlap or touch", () => {
  const { sentence, setups } = samples((number) => ({ time: number < 50 ? 4 * Math.min(number, 9) : 31 }));
  assert.equal(sentence, "No clear difference in building time or tokens.");
  assert.deepEqual(setups[0].timeMs, { known: 10, unknown: 0, q1: 13, median: 22, q3: 31 });
  assert.equal(setups[1].timeMs.q1, 31);
});

test("names only separated metrics and allows the differences to go in opposite directions", () => {
  const { sentence } = samples((number) => ({ time: number < 50 ? 100 : 200, tokens: number < 50 ? 120 : 40 }));
  assert.equal(sentence, "The middle halves show that Example · high had shorter building times than Example · medium and Example · medium had fewer tokens than Example · high.");
  const onlyTime = samples((number) => ({ time: number < 50 ? 100 : 200 }));
  assert.match(onlyTime.sentence, /shorter building times/);
  assert.doesNotMatch(onlyTime.sentence, /tokens/);
});

test("counts missing measurements separately and requires ten recorded values for each claim", () => {
  const { sentence, setups } = samples((number) => ({ time: number < 50 ? 100 : null, tokens: number === 1 ? null : number < 50 ? 40 : 120 }));
  assert.equal(sentence, "Too early to tell (1 more token count for Example · high, 10 more building time measurements for Example · medium).");
  assert.deepEqual(setups[1].timeMs, { known: 0, unknown: 10, q1: null, median: null, q3: null });
  assert.equal(setups[0].tokens.unknown, 1);
  assert.equal(setups[0].tokens.median, 40);
  const partial = samples((number) => ({ time: number < 50 ? 100 : 200, tokens: number === 1 ? null : 40 }),
    { highSize: 9 });
  assert.equal(partial.sentence, "Too early to tell (1 more building time measurement for Example · high, 2 more token counts for Example · high).");
});

test("a run stopped before a builder starts adds zero to the ticket's build cost", () => {
  const stopped = ticket(1, "high", { status: "stopped" });
  const rerun = ticket(1, "high", { run_id: "rerun", started_at: "2026-02-02T12:00:00Z" });
  const costs = (rows, links, turns) => comparisonFacts(rows, links, turns).comparisons[0].setups[0];
  const stoppedCosts = costs([stopped], [], []);
  assert.equal(stoppedCosts.stoppedOrFailed, 1);
  assert.equal(stoppedCosts.timeMs.median, 0);
  assert.equal(stoppedCosts.tokens.median, 0);
  const rerunCosts = costs([stopped, rerun], [link(rerun)], [turn(rerun)]);
  assert.equal(rerunCosts.merged, 1);
  assert.equal(rerunCosts.timeMs.median, 100);
  assert.equal(rerunCosts.tokens.median, 120);
});

test("counts distinct tickets and sums builder turns and repairs across all compared attempts", () => {
  const first = ticket(1, "high", { status: "stopped", repair_count: 2, later_bug_count: null });
  const sameThread = { ...first, run_id: "run-with-same-thread", repair_count: 0 };
  const rerun = ticket(1, "high", {
    server: "example-two", repair_count: 1, later_bug_count: 3, size: "medium", started_at: "2026-02-02T12:00:00Z",
  });
  const failed = ticket(2, "high", { status: "failed", size: null, later_bug_count: null });
  const active = ticket(3, "medium", { status: "paused", size: "large", later_bug_count: null });
  const resumed = ticket(3, "medium", { run_id: "run-resumed", status: "running", size: "large" });
  const risky = ticket(4, "high", { risky: 1 });
  const old = ticket(5, "high", { setup: null, compared: null });
  const changed = ticket(6, "high");
  const conflicting = ticket(6, "medium", { run_id: "run-changed" });
  const excluded = ticket(7, "medium", { compared: 0 });
  const unmeasuredAttempt = { ...failed, run_id: "unmeasured", status: "stopped" };
  const rows = [first, sameThread, rerun, failed, active, resumed, risky, old, changed, conflicting, excluded, unmeasuredAttempt];
  const links = [link(first), link(sameThread, first.run_id), link(rerun), link(rerun, "review"),
    link(failed), link(unmeasuredAttempt), link(active), link(resumed, active.run_id)];
  const turns = [
    turn(first), turn(first, { time: 60, tokens: 30 }),
    turn(rerun, { time: 50, tokens: 30 }), turn(rerun, { thread_id: "review", role: "review", time: 1000, tokens: 1000 }),
    turn(failed), turn(active), turn(active, { thread_id: "unlinked" }),
  ];
  const { unknownSetup, comparisons: [{ setups: [left, right] }] } = comparisonFacts(rows, links, turns);
  assert.equal(unknownSetup, 1);
  assert.equal(left.started, 2);
  assert.equal(left.merged, 1);
  assert.equal(left.stoppedOrFailed, 1);
  assert.equal(left.repairs, 3);
  assert.equal(left.ticketsWithLaterBugs, 1);
  assert.equal(left.unknownLaterBugs, 1);
  assert.deepEqual(left.sizes, { small: 0, medium: 1, large: 0, unknown: 1 });
  assert.equal(left.timeMs.median, 210);
  assert.equal(left.timeMs.unknown, 1);
  assert.equal(left.tokens.median, 180);
  assert.equal(right.started, 1);
  assert.equal(right.finished, 0);
  assert.equal(right.timeMs.median, null);
});

test("keeps separate comparisons when the setup list changes", () => {
  const newer = ticket(2, "high", { setup: setup("high", [high, "Example · low"]) });
  const { comparisons } = comparisonFacts([ticket(1, "high"), newer], [], []);
  assert.deepEqual(comparisons.map(({ setups }) => setups.map(({ name, started }) => [name, started])), [
    [[high, 1], [medium, 0]], [[high, 1], ["Example · low", 0]],
  ]);
});

test("counts a builder that ran on another server than its workflow", () => {
  const row = ticket(1, "high");
  const facts = comparisonFacts([row], [link(row)], [turn(row, { server: "example-helper" })]);
  assert.equal(facts.comparisons[0].setups[0].timeMs.median, 100);
});
