import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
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
  assert.equal([...html.matchAll(/<script>/g)].length, 1);
  assert.doesNotMatch(html, /<script\s|<img|<link|url\(|\bfetch\(|XMLHttpRequest|private-thread-key|private-run-key/);
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
  assert.deepEqual([...html.matchAll(/<h2>(.*?)<\/h2>/g)].map((match) => match[1]), [
    "Comparison", "What stands out", "Weekly usage", "Model and thinking costs", "Ticket outcomes", "Problems", "Server collections",
  ]);
  assert.match(section(html, "Comparison"), /The comparison has not started/);

  const highlights = section(html, "What stands out");
  assert.equal([...highlights.matchAll(/<p>/g)].length, 1);
  assert.doesNotMatch(highlights, /rose|fell/);
  assert.match(highlights, /Example &amp; backup is overdue/);

  const usage = section(html, "Weekly usage");
  assert.match(usage, /<option value="0">All projects<\/option><option value="1">Example &lt;tools&gt;<\/option><option value="2">Other project<\/option>/);
  const [, all, tools, other] = usage.split(/<div data-usage-view(?: hidden)?>/);
  assert.equal([...all.matchAll(/<li>/g)].length, 5);
  assert.match(all, /Main threads <\/span>520 tokens.*?Agent-started threads <\/span>200 tokens/s);
  assert.match(all, /class="fill main" style="--width:72\.\d+%".*?class="fill agent" style="--width:27\.\d+%"/s);
  assert.match(html, /\.agent \{ background: repeating-linear-gradient/);
  assert.match(all, /<details><summary>Weekly table<\/summary>/);
  assert.match(all, /2 Feb 2026<\/th>\s*<td>4<\/td>\s*<td>9 min<\/td>\s*<td>720<\/td>/);
  assert.match(all, /Main threads<\/th>\s*<td>2<small>50%<\/small><\/td>\s*<td>6 min<small>67%<\/small><\/td>\s*<td>520<small>72%<\/small>/);
  assert.match(all, /Agent-started threads<\/th>\s*<td>1<small>25%<\/small><\/td>\s*<td>3 min<small>33%<\/small><\/td>\s*<td>200<small>28%<\/small>/);
  assert.match(all, /Unknown origin<\/th>\s*<td>1<small>25%<\/small><\/td>\s*<td>—<\/td>\s*<td>—<\/td>/);
  assert.match(all, /5 unknown values/);
  assert.match(all, /Unknown week/);
  assert.match(tools, /2 Feb 2026<\/th>\s*<td>4<\/td>/);
  assert.doesNotMatch(other, /2 Feb 2026|520 tokens/);
  assert.match(other, /26 Jan 2026<\/th>\s*<td>1<\/td>/);

  const costs = section(html, "Model and thinking costs");
  assert.match(costs, /Tasks differ, so usage differences cannot tell you which model is better/);
  assert.match(costs, /<h3>Build<\/h3>\s*<details><summary>Few examples \(1 setup\)<\/summary>.*?Model &lt;A&gt; · high<\/th><td>3<\/td>\s*<td>\s*4\.5 min.*?<td>\s*360/s);
  assert.match(costs, /5 unknown values/);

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
  assert.match(full, /Later bugs<\/dt><dd>—/);
  assert.match(full, /20 unknown values/);

  const withoutRuns = section(renderPage({ now, tickets: [ticket()] }), "Ticket outcomes");
  assert.match(withoutRuns, /Unknown model · Unknown thinking level/);
  assert.match(withoutRuns, /Median run tokens<\/dt><dd>—/);
  assert.match(withoutRuns, /3 unknown values/);
});

test("switches the chart and weekly table together and leaves All visible without JavaScript", () => {
  const html = renderPage({ now, turns: [
    turn({ input_tokens: 143_999_980 }),
    turn({ project_title: "</option><script>unsafe</script>", input_tokens: 980 }),
  ] });
  const usage = section(html, "Weekly usage");
  assert.match(usage, /<div id="usage-controls" hidden>/);
  assert.match(usage, /<option value="\d+">&lt;\/option&gt;&lt;script&gt;unsafe&lt;\/script&gt;<\/option>/);
  const views = [...usage.matchAll(/<div data-usage-view( hidden)?>/g)].map((match) => ({ hidden: !!match[1] }));
  assert.deepEqual(views.map(({ hidden }) => hidden), [false, true, true]);
  assert.equal([...usage.matchAll(/144 M tokens/g)].length, 2);

  const controls = { hidden: true };
  let change;
  const picker = {
    selectedIndex: 0,
    addEventListener(event, listener) {
      assert.equal(event, "change");
      change = listener;
    },
  };
  const document = {
    getElementById: (id) => ({ "usage-project": picker, "usage-controls": controls })[id],
    querySelectorAll(selector) {
      assert.equal(selector, "[data-usage-view]");
      return views;
    },
  };
  runInNewContext(usage.match(/<script>(.*?)<\/script>/s)[1], { document });
  assert.equal(controls.hidden, false);
  picker.selectedIndex = 2;
  change();
  assert.deepEqual(views.map(({ hidden }) => hidden), [true, true, false]);
  picker.selectedIndex = 0;
  change();
  assert.deepEqual(views.map(({ hidden }) => hidden), [false, true, true]);
});

function weeklyRuns(project, origin, weeks, rate) {
  return weeks.flatMap((size, offset) => Array.from({ length: size }, (_, index) => turn({
    project_title: project, agent_started: origin,
    started_at: new Date(Date.UTC(2026, 1, 4 - 7 * offset, 12)).toISOString(),
    completed_at: new Date(Date.UTC(2026, 1, 4 - 7 * offset, 12, 1)).toISOString(),
    output_tokens: 0, ...rate(offset, index),
  })));
}

test("names the biggest eligible project or origin change using five full weeks", () => {
  const weeks = [50, 50, 50, 50, 50];
  const steady = () => ({ input_tokens: 100 });
  const rise = (offset) => ({ input_tokens: offset ? 100 : 200, status: offset ? "completed" : "failed" });
  const highlights = (turns) => section(renderPage({ now, turns }), "What stands out");
  const byProject = highlights([
    ...weeklyRuns("A & B", 0, weeks, rise),
    ...weeklyRuns("Steady", 0, weeks, steady),
    ...weeklyRuns("Sparse", null, [50, 50, 49, 50, 50], (offset) => ({ input_tokens: offset ? 1 : 50_000 })),
    ...weeklyRuns("Too few last week", null, [49, 50, 50, 50, 50], (offset) => ({ input_tokens: offset ? 1 : 50_000 })),
    turn({ started_at: "2026-02-10T12:00:00Z", input_tokens: 900_000_000 }),
  ]);
  assert.match(byProject, /Recorded tokens in A &amp; B rose 100% last week compared with the prior four-week average/);
  assert.match(byProject, /Failures and interruptions rose to 50 of 199 runs.+up from 0 of 799 runs/);

  const byOrigin = highlights(["A", "B"].flatMap((project) => [
    ...weeklyRuns(project, 0, weeks, steady),
    ...weeklyRuns(project, 1, weeks, (offset) => ({ input_tokens: offset ? 100 : 64 })),
  ]));
  assert.match(byOrigin, /Recorded tokens in agent-started threads fell 36% last week/);
  assert.match(highlights(weeklyRuns("Growing", 0, [200, 50, 50, 50, 50], () => ({ usage_status: "partial" }))),
    /Recorded runs in Growing rose 300% last week/);
  assert.match(highlights(weeklyRuns("Sparse", 0, [50, 50, 49, 50, 50], rise)), /No highlights for the latest full week/);
});

test("orders model comparisons per role and folds only setups with fewer than ten threads", () => {
  const setup = (model, size, role = "build") => Array.from({ length: size }, (_, index) => turn({
    model, role, thread_id: `${model}-${index}`, input_tokens: 1_440_000,
    completed_at: "2026-02-04T14:36:00Z",
  }));
  const costs = section(renderPage({ now, turns: [
    ...setup("A ten", 10), ...setup("B twelve", 12), ...setup("C nine", 9),
    ...setup("D one", 1), ...setup("E review", 10, "review"),
  ] }), "Model and thinking costs");
  const [build, review] = costs.split("<h3>Review</h3>");
  const [common, few] = build.split("<details><summary>Few examples (2 setups)</summary>");
  assert.match(common, /B twelve .*?<\/th><td>12<\/td>.*?A ten .*?<\/th><td>10<\/td>/s);
  assert.doesNotMatch(common, /C nine|D one/);
  assert.match(common, /<th scope="col">Median time<\/th><th scope="col">Median tokens<\/th>/);
  assert.match(common, /<td>\s*2\.6 h.*?class="fill main" style="--width:100%".*?<td>\s*1\.44 M.*?class="fill main" style="--width:100%"/s);
  assert.match(few, /C nine .*?<\/th><td>9<\/td>.*?D one .*?<\/th><td>1<\/td>/s);
  assert.match(review, /E review .*?<\/th><td>10<\/td>/s);
  assert.doesNotMatch(review, /Few examples/);
});

test("shows five newest tickets and problems and retains every older entry in closed details", () => {
  const dates = Array.from({ length: 12 }, (_, index) => `2026-01-${String(index + 1).padStart(2, "0")}T10:00:00Z`);
  const html = renderPage({
    now,
    tickets: dates.map((ended_at, index) => ticket({
      run_id: `run-${index}`, number: index + 1, title: `Ticket ${index + 1}`, ended_at,
      repair_count: 0, retried_step_count: 0,
    })),
    turns: dates.map((completed_at, index) => turn({
      thread_title: `Problem ${index + 1}`, started_at: completed_at, completed_at, status: "failed",
    })),
  });
  for (const [heading, noun] of [["Ticket outcomes", "ticket"], ["Problems", "problem"]]) {
    const content = section(html, heading);
    const [recent, older] = content.split(`<details><summary>7 older ${noun}s</summary>`);
    const numbers = (list) => Array.from(list.matchAll(/<strong>\w+ (\d+)<\/strong>/g), ([, number]) => Number(number));
    assert.deepEqual(numbers(recent), [12, 11, 10, 9, 8]);
    assert.deepEqual(numbers(older.split("</details>")[0]), [7, 6, 5, 4, 3, 2, 1]);
  }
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
    assert.doesNotMatch(read(), /<h2>Weekly report<\/h2>/);

    for (const [table, row] of [
      ["agent_usage", turn()], ["collection_status", collection],
      ["ticket_outcomes", ticket()], ["ticket_threads", link(ticket(), turn())],
    ]) {
      const columns = Object.keys(row);
      db.exec(`CREATE TABLE ${table} (${columns.join(", ")})`);
      db.prepare(`INSERT INTO ${table} VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(row));
    }
    db.exec("CREATE TABLE weekly_reports (week_start TEXT PRIMARY KEY, report_json TEXT NOT NULL)");
    const save = db.prepare("INSERT INTO weekly_reports VALUES (?, ?)");
    const lastSuggestion = { outcome: "cannot be judged yet", evidence: inventedTitle };
    save.run("2026-02-02", JSON.stringify({
      wentWell: [inventedTitle], wentWrong: [inventedTitle], lastSuggestion,
      improveNext: { change: inventedTitle, why: inventedTitle, measure: inventedTitle },
    }));
    save.run("2026-01-26", JSON.stringify({
      wentWell: ["An older point"], wentWrong: [], lastSuggestion, improveNext: null,
    }));
  } finally {
    db.close();
  }
  const contents = readFileSync(store);
  const populated = run();
  assert.equal(populated.status, 0, populated.stderr);
  assert.match(read(), /Latest collection failed/);
  assert.ok(read().includes(escapedTitle));
  assert.match(read(), /Median run tokens<\/dt><dd>120/);
  const html = read();
  const weekly = section(html, "Weekly report");
  assert.ok(html.indexOf(weekly) < html.indexOf("<h2>What stands out</h2>"));
  const [latest, earlier] = weekly.split("<details><summary>Older weekly reports</summary>");
  assert.match(latest, /2 Feb 2026<\/time> to 8 Feb 2026 UTC/);
  assert.equal(latest.split(escapedTitle).length - 1, 6);
  assert.doesNotMatch(latest, /An older point/);
  assert.match(earlier, /26 Jan 2026.*An older point/s);
  assert.match(earlier, /Too little data for a suggestion this week/);
  assert.doesNotMatch(weekly, /<img/);
  assert.deepEqual(readFileSync(store), contents);

  const previous = read();
  writeFileSync(store, "This is not a SQLite database.");
  const wrong = run();
  assert.equal(wrong.status, 2);
  assert.match(wrong.stderr, /Cannot read the local usage database/);
  assert.equal(read(), previous);
});
