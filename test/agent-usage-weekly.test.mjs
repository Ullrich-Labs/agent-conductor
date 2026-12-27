import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { renderPage } from "../scripts/ops/agent-usage/render.mjs";
import { readStore } from "../scripts/ops/agent-usage/store.mjs";

const command = fileURLToPath(new URL("../scripts/ops/agent-usage/weekly.mjs", import.meta.url));
const dayMs = 86_400_000;
const week = "2026-02-02";
const start = Date.parse(week);
const time = (offset, milliseconds = 0) => new Date(start + offset * dayMs + milliseconds).toISOString();

const report = {
  wentWell: ["One project finished 2 runs."],
  wentWrong: ["1 run was interrupted."],
  improveNext: { change: "Shorten the next review.", why: "It took 5 minutes.", measure: "Check whether it takes less than 5 minutes." },
  lastSuggestion: { outcome: "cannot be judged yet", evidence: "There were 0 suggestions last week." },
};

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "usage-weekly-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "usage.sqlite");
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({ outputPath: path, servers: ["one", "two", "three"].map((name) => ({ name })) }));
  const run = (args, input) => spawnSync(process.execPath, [command, ...args], {
    input, env: { AGENT_USAGE_CONFIG: config, NODE_NO_WARNINGS: "1", PATH: dir }, encoding: "utf8", timeout: 10_000,
  });
  return { path, run, save: (week, value) => run(["save", "--week", week], JSON.stringify(value)) };
}

function populate(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE agent_usage (server, project_title, thread_id, thread_title, agent_started, role,
        model, thinking_level, started_at, completed_at, status, usage_status, input_tokens, output_tokens);
      CREATE TABLE collection_status (server, last_attempt_at, last_success_at, last_error);
      CREATE TABLE ticket_outcomes (server, run_id, number, title, status, started_at, ended_at, repository,
        repair_count, owner_question_count, retried_step_count, later_bug_count);
    `);
    const turn = db.prepare(`INSERT INTO agent_usage VALUES (?, ?, ?, ?, ?, 'build',
      'Example model', ?, ?, ?, ?, ?, ?, 10)`);
    for (const [index, offset] of [-7, -14, -21, -28, -29, 7].entries()) {
      turn.run("one", "Example A", "prior-" + index, "Earlier thread", 0, "medium",
        time(offset), time(offset, 1000), "completed", "complete", (index + 1) * 10);
    }
    turn.run("one", "Example A", "same-id", "Largest thread", 0, "medium", time(0), time(0, 2000), "completed", "complete", 50);
    turn.run("one", "Example A", "same-id", "Largest thread", 0, "medium", time(1), time(1, 2000), "failed", "complete", 50);
    turn.run("two", "Example B", "same-id", "Longest thread", 1, "medium",
      "2026-02-09T00:59:59+01:00", time(7, 4000), "cancelled", "complete", 10);
    turn.run("two", "Example B", "partial", "Incomplete thread", 1, "low", time(6), null, "running", "partial", 50_000);
    turn.run("two", "Example B", null, null, null, null, null, null, "running", "unavailable", null);
    db.exec(`INSERT INTO collection_status VALUES
      ('one', '2026-02-09T06:00:00Z', '2026-02-09T00:00:00Z', NULL),
      ('two', '2026-02-09T06:00:00Z', '2026-02-08T23:00:00Z', 'Connection refused');`);
    const ticket = db.prepare(`INSERT INTO ticket_outcomes VALUES ('one', ?, ?, ?, 'completed', ?, ?,
      'example/tasks', ?, ?, ?, ?)`);
    ticket.run("current", 1, "Example ticket", time(0), time(0, 30_000), 2, 1, 3, 4);
    ticket.run("rerun", 1, "Example ticket", time(1), time(1, 10_000), 1, 0, 0, 4);
    ticket.run("other", 2, "Another ticket", time(6), time(6, 20_000), 0, 0, 0, null);
    ticket.run("prior", 3, "Earlier ticket", time(-7), time(-7, 20_000), 4, 0, 0, 2);
    ticket.run("next", 4, "Next week", time(7), time(7, 20_000), 0, 0, 0, 0);
  } finally {
    db.close();
  }
}

test("computes the full UTC week against four prior weeks and flags gaps without writing the store", (t) => {
  const { path, run } = fixture(t);
  populate(path);
  const original = readFileSync(path);
  const result = run(["facts", "--week", week]);
  assert.equal(result.status, 0, result.stderr);
  const facts = JSON.parse(result.stdout);
  assert.equal(facts.weekStart, week);
  assert.equal(facts.weekEnd, "2026-02-08");
  assert.deepEqual(facts.baselineWeekStarts, ["2026-01-26", "2026-01-19", "2026-01-12", "2026-01-05"]);
  assert.deepEqual(facts.total, {
    current: { runs: 4, threads: 3, timeMs: null, tokens: null, failed: 1, interrupted: 1 },
    previousAverage: { runs: 1, threads: 1, timeMs: 1000, tokens: 35, failed: 0, interrupted: 0 },
  });
  const main = facts.origins.find(({ origin }) => origin === "Main");
  assert.deepEqual(main.current, { runs: 2, threads: 1, timeMs: 4000, tokens: 120, failed: 1, interrupted: 0 });
  const agent = facts.origins.find(({ origin }) => origin === "Agent-started");
  assert.equal(agent.current.threads, 2);
  assert.equal(agent.previousAverage.runs, 0);
  assert.deepEqual(facts.projects.find(({ project }) => project === "Example A").current, main.current);
  assert.deepEqual(facts.setups.find(({ thinkingLevel }) => thinkingLevel === "medium").threadsByWeek, [2, 1, 1, 1, 1]);
  assert.deepEqual(facts.threads.largest.map(({ title, tokens }) => [title, tokens]), [
    ["Largest thread", 120], ["Longest thread", 20],
  ]);
  assert.equal(facts.threads.longest[0].title, "Longest thread");
  assert.equal(facts.threads.previousAverageLargestTokens, 35);
  assert.equal(facts.threads.previousAverageLongestMs, 1000);
  assert.deepEqual(facts.tickets.current, { tickets: 2, runs: 3, timeMs: 60_000, repairs: 3, retries: 3, ownerQuestions: 1, laterBugs: null });
  assert.deepEqual(facts.tickets.previousAverage, { tickets: 0.25, runs: 0.25, timeMs: 5000, repairs: 1, retries: 0, ownerQuestions: 0, laterBugs: 0.5 });
  assert.deepEqual(facts.tickets.currentRuns[0], {
    title: "Example ticket", number: 1, status: "completed", repository: "example/tasks",
    timeMs: 30_000, repairs: 2, ownerQuestions: 1, retries: 3, laterBugs: 4,
  });
  assert.equal(facts.lastSuggestion, null);
  assert.deepEqual(facts.comparison, { unknownSetup: 0, comparisons: [] });
  assert.deepEqual(facts.missing.unknownTokensByWeek, [1, 0, 0, 0, 0]);
  assert.deepEqual(facts.missing.unknownTimeByWeek, [1, 0, 0, 0, 0]);
  assert.equal(facts.missing.runsWithoutWeek, 1);
  assert.deepEqual(facts.missing.serversNotCollectedSinceWeekEnded, [
    { server: "two", lastSuccess: "2026-02-08T23:00:00Z" }, { server: "three", lastSuccess: null },
  ]);
  assert.equal(facts.missing.setupsWithFewerThan10Threads.length, 2);
  assert.deepEqual(readFileSync(path), original);
});

test("compares known run totals when at most 5% of values are missing in a group and week", (t) => {
  const { path, run } = fixture(t);
  populate(path);
  const cases = [
    { count: 21, timeMs: 5000, tokens: 100 },
    { count: 20, timeMs: 4750, tokens: 95 },
    { count: 19, timeMs: null, tokens: null },
  ];
  const db = new DatabaseSync(path);
  try {
    const turn = db.prepare(`INSERT INTO agent_usage VALUES ('one', ?, ?, 'Earlier thread', 0, 'build',
      'Example model', 'medium', ?, ?, 'completed', 'complete', ?, 10)`);
    for (const { count } of cases) {
      for (let index = 0; index < count; index++) {
        turn.run(`Example ${count}`, `thread-${count}`, time(-7),
          index === 0 ? null : time(-7, 1000), index === 1 ? null : 10);
      }
    }
  } finally {
    db.close();
  }

  const result = run(["facts", "--week", week]);
  assert.equal(result.status, 0, result.stderr);
  const facts = JSON.parse(result.stdout);
  for (const { count, timeMs, tokens } of cases) {
    const { current, previousAverage } = facts.projects.find(({ project }) => project === `Example ${count}`);
    assert.equal(current.timeMs, 0);
    assert.equal(current.tokens, 0);
    assert.equal(previousAverage.timeMs, timeMs, `time with one missing value in ${count} runs`);
    assert.equal(previousAverage.tokens, tokens, `tokens with one missing value in ${count} runs`);
  }
});

test("renders weekly report paragraphs in the normal text color and capitalizes the stored outcome", () => {
  const html = renderPage({ now: start, reports: [{ week_start: week, report_json: JSON.stringify(report) }] });
  assert.match(html, /\.weekly-report p:not\(\.meta\) \{ color: var\(--ink\); \}/);
  assert.match(html, /section > p, \.meta \{ color: var\(--muted\); \}/);
  assert.match(html, /<p class="meta"><time datetime="2026-02-02">/);
  assert.match(html, /<h3>Last suggestion<\/h3><p><strong>Cannot be judged yet\.<\/strong>/);
  assert.match(html, /<h2>Weekly report<\/h2>.*?<h2>Comparison<\/h2>/s);
});

test("weekly facts and the page carry the same comparison and state", (t) => {
  const { path, run } = fixture(t);
  populate(path);
  const db = new DatabaseSync(path);
  db.exec(`
    ALTER TABLE ticket_outcomes ADD COLUMN setup;
    ALTER TABLE ticket_outcomes ADD COLUMN compared;
    CREATE TABLE ticket_threads (server, run_id, thread_id);
    INSERT INTO ticket_threads VALUES ('one', 'current', 'missing-usage'), ('one', 'rerun', 'missing-usage');
  `);
  db.prepare("UPDATE ticket_outcomes SET setup = ?, compared = 1 WHERE run_id IN ('current', 'rerun')").run(JSON.stringify({
    model: "Example", effort: "high", roster: ["Example · high", "Example · medium"],
  }));
  db.close();
  const result = run(["facts", "--week", week]);
  assert.equal(result.status, 0, result.stderr);
  const [{ sentence, setups }] = JSON.parse(result.stdout).comparison.comparisons;
  assert.equal(setups[0].started, 1);
  assert.equal(setups[0].repairs, 3);
  assert.equal(setups[0].timeMs.unknown, 1);
  assert.equal(setups[1].started, 0);
  const html = renderPage({ ...readStore(path), now: start });
  assert.ok(html.includes(sentence));
  assert.match(html, /<dt>Median building time<\/dt><dd>— <span class="meta">1 unknown<\/span>/);
});

test("validates before writing, replaces only an exact week and feeds its suggestion into the next report", (t) => {
  const { path, run, save } = fixture(t);
  const missing = run(["facts", "--week", week]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /run the collector first/);
  assert.equal(existsSync(path), false);

  populate(path);
  const prior = save("2026-01-26", report);
  assert.equal(prior.status, 0, prior.stderr);
  const params = ["facts", "--week", week];
  const facts = () => JSON.parse(run(params).stdout);
  assert.deepEqual(facts().lastSuggestion, report.improveNext);

  const first = save(week, report);
  assert.equal(first.status, 0, first.stderr);
  const original = readFileSync(path);
  for (const invalid of [
    run(["save", "--week", week], "{"),
    save(week, { ...report, wentWell: ["1", "2", "3", "4"] }),
    save(week, { ...report, wentWrong: [" "] }),
    save(week, { ...report, improveNext: { change: "Missing evidence." } }),
    save(week, { ...report, lastSuggestion: { outcome: "maybe", evidence: "One run." } }),
    save("2026-02-03", report), save("2026-02-30", report), save("2090-01-02", report),
    run(["facts", "--week"]), run(["facts", "--unexpected"]),
  ]) {
    assert.equal(invalid.status, 2);
    assert.ok(invalid.stderr);
  }
  assert.deepEqual(readFileSync(path), original);
  const replacement = { ...report, wentWell: [], improveNext: null };
  const retry = save(week, replacement);
  assert.equal(retry.status, 0, retry.stderr);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT * FROM weekly_reports ORDER BY week_start").all()
      .map(({ week_start, report_json }) => [week_start, JSON.parse(report_json)]), [
      ["2026-01-26", report], [week, replacement],
    ]);
  } finally {
    db.close();
  }
  assert.equal(JSON.parse(run(["facts", "--week", "2026-02-09"]).stdout).lastSuggestion, null);
});

test("defaults to last Monday through Sunday UTC", (t) => {
  const { run, path } = fixture(t);
  populate(path);
  const result = run(["facts"]);
  assert.equal(result.status, 0, result.stderr);
  const { weekStart, weekEnd } = JSON.parse(result.stdout);
  const beginning = new Date(weekStart);
  const end = Date.parse(weekEnd) + dayMs;
  assert.equal(beginning.getUTCDay(), 1);
  assert.equal(beginning.getTime() + 7 * dayMs, end);
  assert.ok(end <= Date.now() && Date.now() < end + 7 * dayMs);
});
