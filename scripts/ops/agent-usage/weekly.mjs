import { lstatSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { comparisonFacts } from "./comparison.mjs";
import { day, elapsed, groupBy, instant, key, label, monday, problem, sum, ticketKey, totals, usageRuns, week } from "./metrics.mjs";
import { readStore, requireUsageStore, storeConfig, tableNames } from "./store.mjs";

const date = (time) => new Date(time).toISOString().slice(0, 10);
const threadKey = ({ server, thread_id }) => key(server, thread_id);
const knownThreads = (runs) => groupBy(runs.filter(({ thread_id }) => thread_id), threadKey);
const countMissing = (rows, field) => rows.filter((row) => row[field] == null).length;
const average = (values) => values.includes(null) ? null : sum(values) / values.length;

function compare(weeks, summarize) {
  const [current, ...previous] = weeks.map(summarize);
  return {
    current,
    previousAverage: Object.fromEntries(Object.keys(current).map((field) => [
      field, average(previous.map((summary) => summary[field])),
    ])),
  };
}

function runTotals(runs) {
  const { runs: count, time, tokens } = totals(runs);
  const maxMissing = count * 0.05;
  return {
    runs: count,
    threads: knownThreads(runs).size,
    timeMs: countMissing(runs, "time") > maxMissing ? null : time,
    tokens: countMissing(runs, "tokens") > maxMissing ? null : tokens,
    failed: runs.filter(({ status }) => problem(status) === "Failed").length,
    interrupted: runs.filter(({ status }) => problem(status) === "Interrupted").length,
  };
}

function ticketTotals(tickets) {
  const distinct = [...groupBy(tickets, ({ identity }) => identity).values()];
  const bugs = distinct.map((runs) => runs.find(({ laterBugs }) => laterBugs !== null)?.laterBugs ?? null);
  return {
    tickets: distinct.length, runs: tickets.length,
    timeMs: countMissing(tickets, "timeMs") ? null : sum(tickets.map(({ timeMs }) => timeMs)),
    repairs: sum(tickets.map(({ repairs }) => repairs)),
    retries: sum(tickets.map(({ retries }) => retries)),
    ownerQuestions: sum(tickets.map(({ ownerQuestions }) => ownerQuestions)),
    laterBugs: bugs.includes(null) ? null : sum(bugs),
  };
}

function ticketRows(tickets) {
  return tickets.map((ticket) => {
    const start = instant(ticket.started_at);
    const end = instant(ticket.ended_at);
    return {
      identity: ticketKey(ticket),
      date: end ?? start, number: ticket.number, title: ticket.title, repository: ticket.repository, status: ticket.status,
      timeMs: elapsed(start, end), repairs: ticket.repair_count, retries: ticket.retried_step_count,
      ownerQuestions: ticket.owner_question_count, laterBugs: ticket.later_bug_count,
    };
  });
}

function rankThreads(runs) {
  const threads = [...knownThreads(runs).values()].map((rows) => {
    const { server, project_title: project, thread_title: title } = rows[0];
    return { server, project, title, ...runTotals(rows) };
  });
  const top = (field) => threads.filter((thread) => thread[field] !== null)
    .sort((left, right) => right[field] - left[field]).slice(0, 5);
  return { largest: top("tokens"), longest: top("timeMs") };
}

function weeklyFacts({ turns, tickets, ticketThreads, collections, reports }, serverNames, start) {
  const starts = Array.from({ length: 5 }, (_, index) => start - index * week);
  const end = start + week;
  const runs = usageRuns(turns);
  const outcomes = ticketRows(tickets);
  const byWeek = (rows, field) => {
    const groups = groupBy(rows, (row) => monday(row[field]));
    return starts.map((start) => groups.get(start) ?? []);
  };
  const runWeeks = byWeek(runs, "start");
  const ticketWeeks = byWeek(outcomes, "date");
  const cohorts = (getKey) => [...groupBy(runWeeks.flat(), getKey)].map(([name, rows]) => ({
    name, weeks: byWeek(rows, "start"),
  }));
  const setups = cohorts(({ role, model, thinking_level }) => key(label(role), label(model), label(thinking_level)))
    .map(({ name, weeks }) => {
      const [role, model, thinkingLevel] = JSON.parse(name);
      return { role, model, thinkingLevel, threadsByWeek: weeks.map((rows) => knownThreads(rows).size), ...compare(weeks, runTotals) };
    });
  const [current, ...earlier] = runWeeks.map(rankThreads);
  const previousReport = reports.find(({ week_start }) => week_start === date(start - week));
  return {
    weekStart: date(start), weekEnd: date(end - day), baselineWeekStarts: starts.slice(1).map(date),
    total: compare(runWeeks, runTotals),
    projects: cohorts(({ project_title }) => label(project_title))
      .map(({ name, weeks }) => ({ project: name, ...compare(weeks, runTotals) })),
    origins: cohorts(({ agent_started }) => agent_started)
      .map(({ name, weeks }) => ({ origin: name === 0 ? "Main" : name === 1 ? "Agent-started" : "Unknown", ...compare(weeks, runTotals) })),
    setups,
    comparison: comparisonFacts(tickets, ticketThreads, runs),
    threads: {
      ...current,
      previousAverageLargestTokens: average(earlier.map(({ largest }) => largest[0]?.tokens ?? null)),
      previousAverageLongestMs: average(earlier.map(({ longest }) => longest[0]?.timeMs ?? null)),
    },
    tickets: {
      ...compare(ticketWeeks, ticketTotals),
      currentRuns: ticketWeeks[0].map(({ number, title, repository, status, timeMs, repairs, retries, ownerQuestions, laterBugs }) =>
        ({ number, title, repository, status, timeMs, repairs, retries, ownerQuestions, laterBugs })),
    },
    lastSuggestion: previousReport ? JSON.parse(previousReport.report_json).improveNext : null,
    missing: {
      unknownTokensByWeek: runWeeks.map((rows) => countMissing(rows, "tokens")),
      unknownTimeByWeek: runWeeks.map((rows) => countMissing(rows, "time")),
      runsWithoutWeek: countMissing(runs, "start"),
      ticketsWithoutWeek: countMissing(outcomes, "date"),
      unknownLaterBugsByWeek: ticketWeeks.map((rows) => countMissing(rows, "laterBugs")),
      runsByWeek: runWeeks.map((rows) => rows.length),
      serversNotCollectedSinceWeekEnded: [...new Set(serverNames)].flatMap((server) => {
        const lastSuccess = collections.find((row) => row.server === server)?.last_success_at ?? null;
        const success = instant(lastSuccess);
        return success === null || success < end ? [{ server, lastSuccess }] : [];
      }),
      setupsWithFewerThan10Threads: setups.filter(({ threadsByWeek }) => threadsByWeek.some((count) => count < 10))
        .map(({ role, model, thinkingLevel, threadsByWeek }) => ({ role, model, thinkingLevel, threadsByWeek })),
    },
  };
}

function readReport() {
  const record = (value, fields) => value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
  const short = (value) => typeof value === "string" && value.trim().length > 0 && value.length <= 300 && !/[\r\n]/.test(value);
  const points = (value) => Array.isArray(value) && value.length <= 3 && value.every(short);
  let report;
  try {
    report = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    throw new Error("Expected the agent's report as JSON on stdin.");
  }
  if (!record(report, ["wentWell", "wentWrong", "improveNext", "lastSuggestion"]) ||
      !points(report.wentWell) || !points(report.wentWrong)) {
    throw new Error("The report needs wentWell and wentWrong lists of up to three short points, plus improveNext and lastSuggestion.");
  }
  const { improveNext, lastSuggestion } = report;
  if (improveNext !== null && (!record(improveNext, ["change", "why", "measure"]) ||
      !Object.values(improveNext).every(short))) {
    throw new Error("improveNext must contain a short change, why and measure, or be null for too little data.");
  }
  if (!record(lastSuggestion, ["outcome", "evidence"]) ||
      !["helped", "did not help", "cannot be judged yet"].includes(lastSuggestion.outcome) || !short(lastSuggestion.evidence)) {
    throw new Error("lastSuggestion needs a valid outcome and short evidence.");
  }
  return report;
}

function save(path, start, report) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error("Missing store");
  process.umask(0o077);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
    requireUsageStore(tableNames(db), false);
    db.exec(`
      CREATE TABLE IF NOT EXISTS weekly_reports (
        week_start TEXT PRIMARY KEY NOT NULL,
        report_json TEXT NOT NULL
      ) STRICT;
    `);
    db.prepare(`INSERT INTO weekly_reports (week_start, report_json) VALUES (?, ?)
      ON CONFLICT (week_start) DO UPDATE SET report_json = excluded.report_json`).run(date(start), JSON.stringify(report));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function main([command, option, value, ...rest]) {
  if (!["facts", "save"].includes(command) || rest.length ||
      (option === undefined ? command === "save" : option !== "--week" || !value)) {
    throw new Error("Usage: weekly.mjs facts [--week YYYY-MM-DD] or weekly.mjs save --week YYYY-MM-DD < report.json");
  }
  const thisMonday = monday(Date.now());
  const start = option === undefined ? thisMonday - week : instant(value);
  if (start === null || (value !== undefined && value !== date(start)) || start !== monday(start) || start >= thisMonday) {
    throw new Error("--week must be the Monday of a completed UTC week, formatted as YYYY-MM-DD.");
  }
  const { store, serverNames } = storeConfig();
  if (command === "facts") {
    let snapshot;
    try {
      snapshot = readStore(store);
      if (snapshot.storeMissing) throw new Error();
    } catch {
      throw new Error("Cannot read the local usage database. Check outputPath and run the collector first.");
    }
    console.log(JSON.stringify(weeklyFacts(snapshot, serverNames, start)));
  } else {
    const report = readReport();
    try {
      save(store, start, report);
    } catch {
      throw new Error("Cannot save the weekly report. Check that the local usage database exists and is writable.");
    }
    console.log(`Saved weekly report for ${date(start)}`);
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
