import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { renderPage } from "../scripts/ops/agent-usage/render.mjs";

const command = fileURLToPath(new URL("../scripts/ops/agent-usage/page.mjs", import.meta.url));
const now = Date.parse("2026-02-10T12:00:00Z");
const inventedTitle = '<img src=x onerror="alert(1)"> & example';
const escapedTitle = "&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; example";

function turn(changes = {}) {
  return {
    server: "example-one", project_title: "Example <tools>", thread_id: "private-thread-key", thread_title: inventedTitle,
    agent_started: 0, role: "build", model: "Model <A>", thinking_level: "high", status: "completed",
    started_at: "2026-02-04T12:00:00Z", completed_at: "2026-02-04T12:01:00Z", usage_status: "complete",
    input_tokens: 100, cached_input_tokens: 80, output_tokens: 20, ...changes,
  };
}

function ticket(changes = {}) {
  return {
    server: "example-one", run_id: "private-run-key", title: inventedTitle, number: 1, repository: "example/tasks",
    status: "completed", started_at: "2026-02-06T06:00:00Z", ended_at: "2026-02-06T10:00:00Z",
    repair_count: 1, owner_question_count: 2, retried_step_count: 2, later_bug_count: 2, ...changes,
  };
}

function link(outcome, usage) {
  return { server: outcome.server, run_id: outcome.run_id, thread_id: usage.thread_id };
}

function section(html, heading) {
  const start = html.indexOf(`<h2>${heading}</h2>`);
  assert.ok(start >= 0, heading);
  return html.slice(start, html.indexOf("</section>", start));
}

test("renders weekly shares, thread medians, ticket outcomes and problems from collected facts", () => {
  const earlier = [5, 12, 19, 26].map((day) => turn({
    project_title: "Other project", thread_id: `review-${day}`, agent_started: 1, role: "review",
    model: "Reviewer", thinking_level: "low", input_tokens: 10, output_tokens: 10,
    started_at: `2026-01-${String(day).padStart(2, "0")}T12:00:00Z`,
    completed_at: `2026-01-${String(day).padStart(2, "0")}T12:01:00Z`,
  }));
  const main = turn();
  const agent = turn({
    status: "failed", agent_started: 1, started_at: "2026-02-04T13:00:00Z", completed_at: "2026-02-04T13:03:00Z",
    input_tokens: 180, output_tokens: 20,
  });
  const otherServer = turn({
    server: "example-two", status: "cancelled", thread_title: "Stopped run",
    completed_at: "2026-02-04T12:05:00Z", input_tokens: 380, output_tokens: 20,
  });
  const partial = turn({
    thread_id: "partial", agent_started: null, completed_at: null, usage_status: "partial",
  });
  const undated = turn({ thread_id: null, started_at: null, completed_at: null, thinking_level: null });
  const outcome = ticket();
  const rerun = ticket({
    server: otherServer.server, run_id: "rerun", title: "Earlier ticket",
    started_at: "2026-02-05T09:00:00Z", ended_at: "2026-02-05T10:00:00Z",
  });
  const failedServer = {
    server: "Example & backup", last_success_at: "2026-02-06T12:00:00Z", last_attempt_at: "2026-02-10T10:00:00Z",
    last_error: "Connection refused <example>",
  };
  const html = renderPage({
    now, turns: [...earlier, main, agent, otherServer, partial, undated], tickets: [rerun, outcome],
    ticketThreads: [link(outcome, main), link(outcome, main), link(outcome, earlier[0]), link(rerun, otherServer)],
    collections: [failedServer, {
      server: "Example current", last_success_at: "2026-02-10T11:00:00Z", last_attempt_at: "2026-02-10T11:00:00Z",
    }],
  });

  assert.match(html, /^<!doctype html>/);
  assert.match(html, /width=device-width/);
  assert.match(html, /prefers-color-scheme: dark/);
  assert.doesNotMatch(html, /<script|<img|<link|url\(|private-thread-key|private-run-key/);
  assert.deepEqual([...html.matchAll(/<h2>(.*?)<\/h2>/g)].map((match) => match[1]), [
    "What stands out", "Weekly usage", "Model and thinking costs", "Ticket outcomes", "Problems", "Server collections",
  ]);

  const highlights = section(html, "What stands out");
  assert.equal([...highlights.matchAll(/<p>/g)].length, 3);
  assert.match(highlights, /Recorded runs rose 300% last week.+4 runs last week, 4 runs before/);
  assert.match(highlights, /Failures and interruptions rose to 2 of 4 runs.+up from 0 of 4 runs/);
  assert.match(highlights, /Example &amp; backup is overdue/);

  const weekly = section(html, "Weekly usage");
  assert.match(weekly, /Week of 2 Feb 2026<\/strong> · 4 runs\s+· Time 9 min \(1 unknown\)\s+· Tokens 720 \(1 unknown\)/);
  assert.match(weekly, /Main threads.*?2 · 50%.*?6 min · 66.7% of known time.*?520 · 72.2% of known tokens/s);
  assert.match(weekly, /Agents they started.*?1 · 25%.*?200 · 27.8% of known tokens/s);
  assert.match(weekly, /Unknown origin.*?Unknown \(1 missing\)/s);
  assert.match(weekly, /<summary>Example &lt;tools&gt; · 5 runs<\/summary>/);
  assert.match(weekly, /<summary>Other project · 4 runs<\/summary>/);
  assert.match(weekly, /Unknown week/);

  const costs = section(html, "Model and thinking costs");
  assert.match(costs, /Tasks differ, so usage differences cannot tell you which model is better/);
  assert.match(costs, /Build · Model &lt;A&gt; · high<\/h3>\s*<p>3 threads<\/p>/);
  assert.match(costs, /Median time<\/dt><dd>4.5 min \(1 unknown\)/);
  assert.match(costs, /Median tokens<\/dt><dd>360 \(1 unknown\)/);
  assert.match(costs, /Unknown thread for 1 run/);

  const outcomes = section(html, "Ticket outcomes");
  assert.match(outcomes, /Model &lt;A&gt; · high<\/h3>\s*<p>1 ticket across 2 runs/);
  assert.match(outcomes, /too few to compare quality/);
  assert.match(outcomes, /Finished runs<\/dt><dd>2 of 2/);
  assert.match(outcomes, /Repairs<\/dt><dd>2/);
  assert.match(outcomes, /Owner questions<\/dt><dd>4/);
  assert.match(outcomes, /Later bugs<\/dt><dd>2/);
  assert.match(outcomes, /Median elapsed time<\/dt><dd>2\.5 h/);
  assert.match(outcomes, /Median run tokens<\/dt><dd>370/);
  assert.ok(outcomes.includes(escapedTitle) && outcomes.indexOf(escapedTitle) < outcomes.indexOf("Earlier ticket"));

  const problems = section(html, "Problems");
  assert.match(problems, /2 repeated steps · 1 repair/);
  assert.match(problems, /Failed run[\s\S]+Stopped run[\s\S]+Interrupted run/);
  assert.ok(problems.indexOf("Earlier ticket") < problems.indexOf("Failed run"));

  const status = section(html, "Server collections");
  assert.match(status, /Example &amp; backup.*?Latest collection failed.*?Last collected 6 Feb 2026.*?Overdue.*?Attempted 10 Feb 2026.*?Connection refused &lt;example&gt;/s);
  assert.match(status, /Example current<\/strong>\s*<span class="meta">Last collected 10 Feb 2026/);
});

test("marks the quality sample below 20 distinct tickets and counts unknown ticket values", () => {
  const usage = turn();
  const tickets = Array.from({ length: 20 }, (_, index) => ticket({
    run_id: `run-${index}`, number: index + 1, later_bug_count: null,
  }));
  const report = (rows) => section(renderPage({
    now, turns: [usage], tickets: rows, ticketThreads: rows.map((row) => link(row, usage)),
  }), "Ticket outcomes");
  assert.match(report(tickets.slice(1)), /19 tickets\s+· <strong>too few to compare quality/);
  const full = report(tickets);
  assert.match(full, /20 tickets/);
  assert.doesNotMatch(full, /too few to compare quality/);
  assert.match(full, /Later bugs<\/dt><dd>Unknown \(20 missing\)/);

  const withoutRuns = section(renderPage({ now, tickets: [ticket()] }), "Ticket outcomes");
  assert.match(withoutRuns, /Unknown model · Unknown thinking level/);
  assert.match(withoutRuns, /Median run tokens<\/dt><dd>Unknown \(1 missing\)/);
});

test("writes an offline private report for a missing, empty or populated local store", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "usage-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "config.json");
  const store = join(dir, "usage.sqlite");
  const output = `${store}.html`;
  const collection = {
    server: "example-one", last_attempt_at: "2026-02-10T10:00:00Z", last_success_at: null, last_error: "Connection refused",
  };
  writeFileSync(config, JSON.stringify({ outputPath: store, servers: [{ name: "example-one" }, { name: "never-read" }] }));
  const run = () => spawnSync(process.execPath, [command], {
    env: { AGENT_USAGE_CONFIG: config, NODE_NO_WARNINGS: "1", PATH: dir }, encoding: "utf8", timeout: 10_000,
  });
  const read = () => readFileSync(output, "utf8");

  const missing = run();
  assert.equal(missing.status, 0, missing.stderr);
  assert.ok(missing.stdout.includes(output));
  assert.equal(existsSync(store), false);
  assert.match(read(), /No usage database yet. Run the collector/);
  assert.match(read(), /never-read<\/strong>\s*<span class="meta">Never collected successfully/);
  assert.equal(statSync(output).mode & 0o777, 0o600);

  const db = new DatabaseSync(store);
  try {
    const empty = run();
    assert.equal(empty.status, 0, empty.stderr);
    assert.match(read(), /The usage database has no runs or tickets yet/);

    for (const [table, row] of [
      ["agent_usage", turn()], ["collection_status", collection],
      ["ticket_outcomes", ticket()], ["ticket_threads", link(ticket(), turn())],
    ]) {
      const columns = Object.keys(row);
      db.exec(`CREATE TABLE ${table} (${columns.join(", ")})`);
      db.prepare(`INSERT INTO ${table} VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(row));
    }
  } finally {
    db.close();
  }
  const contents = readFileSync(store);
  const populated = run();
  assert.equal(populated.status, 0, populated.stderr);
  assert.match(read(), /Latest collection failed/);
  assert.ok(read().includes(escapedTitle));
  assert.match(read(), /Median run tokens<\/dt><dd>120/);
  assert.deepEqual(readFileSync(store), contents);

  const previous = read();
  writeFileSync(store, "This is not a SQLite database.");
  const wrong = run();
  assert.equal(wrong.status, 2);
  assert.match(wrong.stderr, /Cannot read the local usage database/);
  assert.equal(read(), previous);
});
