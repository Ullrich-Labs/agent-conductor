import {
  day, week, instant, elapsed, monday, groupBy, key, sum, measure, completeSum, problem, totals, usageRuns, label, ticketKey,
} from "./metrics.mjs";
import { comparisonFacts } from "./comparison.mjs";

const overdueAfter = 2 * day;
const integer = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 });
const date = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });
const shortDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const timestamp = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const roles = new Map([["build", "Build"], ["review", "Review"], ["other", "Other work"]]);
const mainThreads = "Main threads";
const agentThreads = "Agent-started threads";
const origins = new Map([[0, mainThreads], [1, agentThreads], [null, "Unknown origin"]]);
const ticketStatuses = new Map([
  ["completed", "Finished"], ["succeeded", "Finished"], ["running", "In progress"], ["pending", "Pending"],
  ["queued", "Queued"], ["waiting", "Waiting"], ["paused", "Paused"],
]);

const escape = (value) => String(value).replace(/[&<>"']/g, (ch) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[ch]);
const count = (n, noun) => `${integer.format(n)} ${noun}${n === 1 ? "" : "s"}`;
const percent = (part, whole) => `${integer.format(100 * part / whole)}%`;
const tokens = (n) => compact.format(n).replace(/([KMBT])$/, " $1");
const when = (time) => time === null ? "Unknown date" : `${timestamp.format(time)} UTC`;

function duration(ms) {
  const seconds = ms / 1000;
  if (seconds < 60) return `${decimal.format(seconds)} s`;
  if (seconds < 3600) return `${decimal.format(seconds / 60)} min`;
  return `${decimal.format(seconds / 3600)} h`;
}

function compareNewest(left, right) {
  return (right ?? -Infinity) - (left ?? -Infinity) || 0;
}

function median(values) {
  const ordered = values.toSorted((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

function display(value, format) {
  return value === null ? "—" : format(value);
}

function unknownCount(rows, values) {
  const missing = sum(rows.map((row) => values(row).filter((value) => value == null).length));
  return `<p class="meta">${count(missing, "unknown value")}.</p>`;
}

function workflowStatus(status) {
  return problem(status) ?? ticketStatuses.get(status) ?? "Unknown status";
}

function setupName(model, thinking) {
  return `${model ?? "Unknown model"} · ${thinking ?? "Unknown thinking level"}`;
}

function collectionFacts(collections, serverNames, now) {
  const byName = new Map(collections.map((row) => [row.server, row]));
  return [...new Set([...serverNames, ...byName.keys()])].sort().map((name) => {
    const row = byName.get(name);
    const success = instant(row?.last_success_at);
    return {
      name, success, attempt: instant(row?.last_attempt_at), error: row?.last_error,
      overdue: success === null || now - success > overdueAfter,
    };
  });
}

function comparison(turns, latest) {
  const byWeek = groupBy(turns, ({ start }) => monday(start));
  const weeks = Array.from({ length: 5 }, (_, index) => byWeek.get(latest - index * week) ?? []);
  if (weeks.some((runs) => runs.length < 50)) return null;
  const [current, ...earlier] = weeks;
  return { current, previous: earlier.flat() };
}

function highlights(turns, projects, collections, now) {
  const sentences = [];
  const latest = monday(now) - week;
  const byOrigin = groupBy(turns, ({ agent_started }) => agent_started);
  const cohorts = [
    ...projects.filter(([title]) => title !== null),
    ["main threads", byOrigin.get(0) ?? []],
    ["agent-started threads", byOrigin.get(1) ?? []],
  ];
  const changes = cohorts.flatMap(([name, runs]) => {
    const sample = comparison(runs, latest);
    if (!sample) return [];
    const { current, previous } = sample;
    return [
      ["Recorded runs", current.length, previous.length],
      ["Recorded run time", completeSum(current, "time"), completeSum(previous, "time")],
      ["Recorded tokens", completeSum(current, "tokens"), completeSum(previous, "tokens")],
    ].filter(([, after, before]) => after !== null && before > 0)
      .map(([metric, after, before]) => ({ name, metric, change: after / (before / 4) - 1 }));
  }).sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
  const biggest = changes[0];
  if (biggest && Math.round(100 * Math.abs(biggest.change)) > 0) {
    sentences.push(`${biggest.metric} in ${biggest.name} ${biggest.change > 0 ? "rose" : "fell"} ${percent(Math.abs(biggest.change), 1)} last week compared with the prior four-week average.`);
  }
  const overall = comparison(turns, latest);
  if (overall) {
    const { current, previous } = overall;
    const failed = (rows) => rows.filter(({ status }) => problem(status)).length;
    const currentFailures = failed(current);
    const previousFailures = failed(previous);
    const currentRate = currentFailures / current.length;
    const previousRate = previousFailures / previous.length;
    if (currentFailures >= 2 && currentRate >= previousRate + 0.1 && currentRate >= 2 * previousRate) {
      sentences.push(`Failures and interruptions rose to ${currentFailures} of ${count(current.length, "run")} last week, up from ${previousFailures} of ${count(previous.length, "run")} in the prior four weeks.`);
    }
  }
  const oldest = collections.filter(({ overdue }) => overdue)
    .sort((a, b) => compareNewest(b.success, a.success))[0];
  if (oldest) {
    sentences.push(oldest.success === null
      ? `${oldest.name} has never had a successful collection.`
      : `${oldest.name} is overdue for collection and was last collected on ${when(oldest.success)}.`);
  }
  return sentences.length ? sentences.map((sentence) => `<p>${escape(sentence)}</p>`).join("") : "<p>No highlights for the latest full week.</p>";
}

function stats(pairs) {
  return `<dl class="stats">${pairs.map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join("")}</dl>`;
}

function weeklyTotals(turns) {
  return [...groupBy(turns, ({ start }) => monday(start))]
    .sort(([left], [right]) => compareNewest(left, right))
    .map(([start, runs]) => {
      const byOrigin = groupBy(runs, ({ agent_started }) => agent_started ?? null);
      return {
        start, total: totals(runs),
        byOrigin: [...origins.keys()].map((origin) => totals(byOrigin.get(origin) ?? [])),
      };
    });
}

function bar(kind, value, max) {
  const width = max ? 100 * value / max : 0;
  return `<span class="fill ${kind}" style="--width:${width}%"></span>`;
}

function weeklyChart(weeks) {
  const dated = weeks.filter(({ start }) => start !== null);
  if (!dated.length) return "<p>No dated runs to chart.</p>";
  const max = dated.reduce((largest, { byOrigin: [main, agent] }) =>
    Math.max(largest, (main.tokens ?? 0) + (agent.tokens ?? 0)), 0);
  const value = (n) => display(n, (amount) => `${tokens(amount)} tokens`);
  return `<figure>
    <figcaption>Tokens by week starting Monday (UTC)</figcaption>
    <div class="legend"><span><i class="main" aria-hidden="true"></i>${mainThreads}</span>
      <span><i class="agent" aria-hidden="true"></i>${agentThreads}</span></div>
    <ol class="weeks">
      ${dated.map(({ start, byOrigin: [main, agent] }) => `<li>
        <div class="week-heading"><strong><time datetime="${new Date(start).toISOString().slice(0, 10)}" title="${date.format(start)}">${shortDate.format(start)}</time></strong>
          <span><i class="main" aria-hidden="true"></i><span class="sr-only">${mainThreads} </span>${value(main.tokens)}</span>
          <span><i class="agent" aria-hidden="true"></i><span class="sr-only">${agentThreads} </span>${value(agent.tokens)}</span>
        </div>
        <div class="bar" aria-hidden="true">${bar("main", main.tokens, max)}${bar("agent", agent.tokens, max)}</div>
      </li>`).join("")}
    </ol>
  </figure>`;
}

function weeklyTable(weeks) {
  const cell = (value, format, total) => `<td>${display(value, format)}${value !== null && total
    ? `<small>${percent(value, total)}</small>` : ""}</td>`;
  const row = (name, values, total) => `<tr><th scope="row">${name}</th>
    ${cell(values.runs, integer.format, total?.runs)}
    ${cell(values.time, duration, total?.time)}
    ${cell(values.tokens, tokens, total?.tokens)}</tr>`;
  return `<details><summary>Weekly table</summary>
    <p class="meta">Shares use recorded values. A dash means no value was recorded.</p>
    <table class="weekly-table">
      <thead><tr><th scope="col">Week / origin</th><th scope="col">Runs</th><th scope="col">Time</th><th scope="col">Tokens</th></tr></thead>
      ${weeks.map(({ start, total, byOrigin }) => `<tbody>
        ${row(start === null ? "Unknown week" : date.format(start), total)}
        ${[...origins.values()].map((name, index) => byOrigin[index].runs ? row(name, byOrigin[index], total) : "").join("")}
      </tbody>`).join("")}
    </table>
  </details>`;
}

function usage(turns, projects) {
  if (!turns.length) return "<p>No runs collected yet.</p>";
  const views = [["All projects", turns], ...projects.map(([title, rows]) => [title ?? "Unknown project", rows])];
  return `<div id="usage-controls" hidden>
    <label for="usage-project">Project</label>
    <select id="usage-project" autocomplete="off">${views.map(([title], index) => `<option value="${index}">${escape(title)}</option>`).join("")}</select>
  </div>
  ${views.map(([, rows], index) => {
    const weeks = weeklyTotals(rows);
    return `<div data-usage-view${index ? " hidden" : ""}>
      ${weeklyChart(weeks)}
      ${unknownCount(rows, (run) => [label(run.project_title), run.start, run.agent_started, run.time, run.tokens])}
      ${weeklyTable(weeks)}
    </div>`;
  }).join("")}
  <script>
    const picker = document.getElementById("usage-project");
    const views = document.querySelectorAll("[data-usage-view]");
    picker.addEventListener("change", () => {
      views.forEach((view, index) => { view.hidden = index !== picker.selectedIndex; });
    });
    document.getElementById("usage-controls").hidden = false;
  </script>`;
}

function modelCosts(turns) {
  const knownThreads = turns.filter(({ thread_id }) => thread_id);
  const byRole = groupBy(knownThreads, ({ role }) => roles.get(role) ?? "Unknown role");
  const comparisons = [...roles.values(), "Unknown role"].filter((role) => byRole.has(role)).map((role) => {
    const groups = groupBy(byRole.get(role), ({ model, thinking_level }) => key(label(model), label(thinking_level)));
    const setups = [...groups].map(([group, rows]) => {
      const name = setupName(...JSON.parse(group));
      const threads = [...groupBy(rows, ({ server, thread_id }) => key(server, thread_id)).values()];
      return {
        name, threads: threads.length,
        time: measure(threads.map((runs) => completeSum(runs, "time")), median),
        tokens: measure(threads.map((runs) => completeSum(runs, "tokens")), median),
      };
    }).sort((a, b) => b.threads - a.threads || a.name.localeCompare(b.name));
    const common = setups.filter(({ threads }) => threads >= 10);
    const few = setups.slice(common.length);
    const largest = (field) => setups.reduce((max, setup) => Math.max(max, setup[field]), 0);
    const maxTime = largest("time");
    const maxTokens = largest("tokens");
    const metric = (value, format, max) => `<td>
      ${display(value, format)}
      <div class="bar" aria-hidden="true">${bar("main", value, max)}</div>
    </td>`;
    const table = (items) => `<table class="setup-table">
      <thead><tr><th scope="col">Setup</th><th scope="col">Threads</th><th scope="col">Median time</th><th scope="col">Median tokens</th></tr></thead>
      <tbody>${items.map((setup) => `<tr>
        <th scope="row">${escape(setup.name)}</th><td>${integer.format(setup.threads)}</td>
        ${metric(setup.time, duration, maxTime)}${metric(setup.tokens, tokens, maxTokens)}
      </tr>`).join("")}</tbody>
    </table>`;
    return `<div class="role"><h3>${role}</h3>
      ${common.length ? table(common) : ""}
      ${few.length ? `<details><summary>Few examples (${count(few.length, "setup")})</summary>${table(few)}</details>` : ""}
    </div>`;
  }).join("");
  return `<p>Tasks differ, so usage differences cannot tell you which model is better.
    Each thread counts once per setup it used. Medians use complete measurements.</p>
    ${comparisons || "<p>No thread costs available yet.</p>"}
    ${turns.length ? unknownCount(turns, (run) => [
      run.thread_id || null, roles.get(run.role), label(run.model), label(run.thinking_level), run.time, run.tokens,
    ]) : ""}`;
}

function ticketFacts(tickets, links, turns) {
  const byThread = groupBy(turns, ({ server, thread_id }) => key(server, thread_id));
  const byRun = groupBy(links, ({ server, run_id }) => key(server, run_id));
  return tickets.map((ticket) => {
    const run = key(ticket.server, ticket.run_id);
    const threads = new Set((byRun.get(run) ?? []).map(({ thread_id }) => key(ticket.server, thread_id)));
    const runs = [...threads].flatMap((thread) => byThread.get(thread) ?? []);
    const builds = runs.filter(({ role }) => role === "build");
    const settings = builds.map(({ model, thinking_level }) => [label(model), label(thinking_level)]);
    const setups = new Set(settings.map(([model, thinking]) => key(model, thinking)));
    const [model, thinking] = setups.size === 1 ? settings[0] : [null, null];
    const varied = (index) => new Set(settings.map((setting) => setting[index]).filter(Boolean)).size > 1;
    const start = instant(ticket.started_at);
    const end = instant(ticket.ended_at);
    return {
      ...ticket, identity: ticketKey(ticket), model, thinking, mixed: varied(0) || varied(1),
      title: label(ticket.title) ?? "Untitled ticket", date: end ?? start, time: elapsed(start, end),
      tokens: [...threads].every((thread) => byThread.has(thread)) ? completeSum(runs, "tokens") : null,
    };
  }).sort((a, b) => compareNewest(a.date, b.date));
}

function ticketSetup(ticket) {
  return ticket.mixed ? "Multiple build setups" : setupName(ticket.model, ticket.thinking);
}

function recentEntries(rows, noun, entry) {
  const list = (items) => `<ul class="entries">${items.map(entry).join("")}</ul>`;
  const older = rows.slice(5);
  return `${list(rows.slice(0, 5))}${older.length
    ? `<details><summary>${count(older.length, `older ${noun}`)}</summary>${list(older)}</details>` : ""}`;
}

function outcomes(tickets) {
  if (!tickets.length) return "<p>No tickets collected yet.</p>";
  const groups = groupBy(tickets, ({ model, thinking, mixed }) => key(model, thinking, mixed));
  const cards = [...groups.values()].map((rows) => {
    const distinct = [...groupBy(rows, ({ identity }) => identity).values()];
    return `<article class="card">
      <h3>${escape(ticketSetup(rows[0]))}</h3>
      <p>${count(distinct.length, "ticket")}${distinct.length === rows.length ? "" : ` across ${count(rows.length, "run")}`}
      ${distinct.length < 20 ? " · <strong>too few to compare quality</strong>" : ""}</p>
      ${stats([
        ["Finished runs", `${rows.filter(({ status }) => workflowStatus(status) === "Finished").length} of ${rows.length}`],
        ["Repairs", integer.format(sum(rows.map(({ repair_count }) => repair_count)))],
        ["Owner questions", integer.format(sum(rows.map(({ owner_question_count }) => owner_question_count)))],
        ["Later bugs", display(measure(distinct.map((runs) => runs.find(({ later_bug_count }) => later_bug_count != null)?.later_bug_count ?? null), sum), integer.format)],
        ["Median elapsed time", display(measure(rows.map(({ time }) => time), median), duration)],
        ["Median run tokens", display(measure(rows.map(({ tokens }) => tokens), median), tokens)],
      ])}
    </article>`;
  }).join("");
  const recent = recentEntries(tickets, "ticket", (ticket) => `<li>
    <strong>${escape(ticket.title)}</strong>
    <span class="meta">${workflowStatus(ticket.status)} · ${escape(ticketSetup(ticket))} · ${when(ticket.date)}</span>
  </li>`);
  return `${recent}
    <details><summary>Outcomes by build setup</summary>
      <p class="meta">Elapsed time includes waits. Tokens cover all linked threads.</p>
      <div class="cards">${cards}</div>
    </details>
    ${unknownCount(tickets, (ticket) => [
      ticket.time, ticket.tokens, ticket.later_bug_count, ...(ticket.mixed ? [] : [ticket.model, ticket.thinking]),
      workflowStatus(ticket.status) === "Unknown status" ? null : ticket.status,
    ])}`;
}

function problems(turns, tickets) {
  const entries = [
    ...turns.filter(({ status }) => problem(status)).map((turn) => ({
      date: turn.end ?? turn.start, title: label(turn.thread_title) ?? "Untitled thread",
      detail: `${problem(turn.status)} run`,
    })),
    ...tickets.flatMap((ticket) => {
      const issues = [];
      if (problem(ticket.status)) issues.push(`${problem(ticket.status)} ticket`);
      if (ticket.retried_step_count) issues.push(count(ticket.retried_step_count, "repeated step"));
      if (ticket.repair_count) issues.push(count(ticket.repair_count, "repair"));
      return issues.length ? [{ date: ticket.date, title: ticket.title, detail: issues.join(" · ") }] : [];
    }),
  ].sort((a, b) => compareNewest(a.date, b.date));
  if (!entries.length) return "<p>No problems recorded.</p>";
  return `${recentEntries(entries, "problem", ({ date, title, detail }) => `<li>
    <strong>${escape(title)}</strong><span class="meta">${detail} · ${when(date)}</span>
  </li>`)}
    ${unknownCount(entries, ({ date }) => [date])}`;
}

function collectionStatus(collections) {
  if (!collections.length) return "<p>No collection recorded yet.</p>";
  return `<ul class="entries">${collections.map(({ name, success, attempt, error, overdue }) => `<li>
    <strong>${escape(name)}</strong>${error ? ' <strong class="warning">Latest collection failed</strong>' : ""}
    <span class="meta">${success === null ? "Never collected successfully" : `Last collected ${when(success)}`}
    ${overdue && success !== null ? " · Overdue" : ""}</span>
    ${error ? `<span class="meta">Attempted ${when(attempt)} · ${escape(error)}</span>` : ""}
  </li>`).join("")}</ul>`;
}

function weeklyReports(reports) {
  if (!reports.length) return "";
  const [latest, ...older] = reports.toSorted((a, b) => b.week_start.localeCompare(a.week_start));
  const dates = ({ week_start }) => {
    const start = instant(week_start);
    return `<time datetime="${escape(week_start)}">${date.format(start)}</time> to ${date.format(start + 6 * day)} UTC`;
  };
  const points = (items) => items.length ? `<ul>${items.map((point) => `<li>${escape(point)}</li>`).join("")}</ul>`
    : "<p>Nothing to report.</p>";
  const content = ({ report_json }) => {
    const { wentWell, wentWrong, improveNext, lastSuggestion } = JSON.parse(report_json);
    const { outcome, evidence } = lastSuggestion;
    const outcomeLabel = outcome.charAt(0).toUpperCase() + outcome.slice(1);
    return `<h3>What went well</h3>${points(wentWell)}
      <h3>What went wrong</h3>${points(wentWrong)}
      <h3>Improve next</h3>${improveNext
        ? `<p><strong>${escape(improveNext.change)}</strong></p><p>${escape(improveNext.why)}</p>
          <p><strong>Check next week.</strong> ${escape(improveNext.measure)}</p>`
        : "<p>Too little data for a suggestion this week.</p>"}
      <h3>Last suggestion</h3><p><strong>${escape(outcomeLabel)}.</strong> ${escape(evidence)}</p>`;
  };
  return `<section class="weekly-report">
    <h2>Weekly report</h2>
    <p class="meta">${dates(latest)}</p>
    ${content(latest)}
    ${older.length ? `<details><summary>Older weekly reports</summary>
      ${older.map((report) => `<article class="card"><h3>${dates(report)}</h3>${content(report)}</article>`).join("")}
    </details>` : ""}
  </section>`;
}

function builderComparison({ comparisons, unknownSetup }) {
  if (!comparisons.length && !unknownSetup) return "<p>The comparison has not started.</p>";
  const value = (amount, format, unknown = 0) =>
    `${display(amount, format)}${unknown ? ` <span class="meta">${integer.format(unknown)} unknown</span>` : ""}`;
  const sections = comparisons.map(({ sentence, setups }) => `
    <p><strong>${escape(sentence)}</strong></p>
    <div class="cards">${setups.map((setup) => `<article class="card">
      <h3>${escape(setup.name)}</h3>
      ${stats([
        ["Started", integer.format(setup.started)],
        ["Merged", integer.format(setup.merged)],
        ["Stopped or failed", value(setup.stoppedOrFailed, integer.format, setup.unknownOutcome)],
        ["Repairs", value(setup.repairs, integer.format, setup.unknownRepairs)],
        ["Tickets with a later bug", value(setup.ticketsWithLaterBugs, integer.format, setup.unknownLaterBugs)],
        ["Median building time", value(setup.timeMs.median, duration, setup.timeMs.unknown)],
        ["Median build tokens", value(setup.tokens.median, tokens, setup.tokens.unknown)],
        ["Sizes", Object.entries(setup.sizes).filter(([size, total]) => size !== "unknown" || total)
          .map(([size, total]) => `${integer.format(total)} ${size}`).join(" · ")],
      ])}
    </article>`).join("")}</div>`).join("");
  return `${sections}
    ${unknownSetup ? `<p>${count(unknownSetup, "ticket")} with an unknown or conflicting setup.</p>` : ""}
    ${comparisons.length ? `<p class="meta">Medians use finished tickets with complete measurements. Building time counts time spent in builder turns.
      Small differences in repairs, failures and later bugs can be chance.</p>` : ""}`;
}

export function renderPage({
  turns = [], tickets = [], ticketThreads = [], collections = [], serverNames = [], reports = [], storeMissing = false, now,
}) {
  const runs = usageRuns(turns);
  const collected = collectionFacts(collections, serverNames, now);
  const results = ticketFacts(tickets, ticketThreads, runs);
  const projects = [...groupBy(runs, ({ project_title }) => label(project_title))]
    .sort(([left], [right]) => (left ?? "Unknown project").localeCompare(right ?? "Unknown project"));
  const empty = storeMissing ? "No usage database yet. Run the collector to start the report."
    : "The usage database has no runs or tickets yet.";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent usage</title>
<style>
  :root { color-scheme: light; --paper: #f5f5f0; --card: #fff; --ink: #232923; --muted: #545f54; --line: #d5dbd0; --accent: #27624d; --warning: #994712; }
  @media (prefers-color-scheme: dark) {
    :root { color-scheme: dark; --paper: #171c19; --card: #222924; --ink: #edf1e9; --muted: #b4bfb3; --line: #444f46; --accent: #90d5b5; --warning: #ffbc8f; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--paper); color: var(--ink); font: 1rem/1.4 system-ui, sans-serif; overflow-wrap: anywhere; }
  main { max-width: 58rem; margin: auto; padding: 1rem; }
  header { padding: .5rem 0; }
  h1, h2, h3, p { margin: 0 0 .5rem; }
  h1 { font-size: 2rem; }
  h2 { font-size: 1.35rem; }
  h3 { font-size: 1.08rem; }
  section { border-top: 1px solid var(--line); padding: .9rem 0; }
  section > p, .meta { color: var(--muted); }
  .cards, .stats { display: grid; gap: .65rem; }
  .cards { grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr)); }
  .stats { grid-template-columns: repeat(auto-fit, minmax(min(100%, 7.5rem), 1fr)); margin: 0; }
  .stats dt, .meta { font-size: .875rem; }
  .stats dd { margin: 0; font-weight: 650; font-variant-numeric: tabular-nums; }
  .card { min-width: 0; background: var(--card); border: 1px solid var(--line); border-radius: .65rem; padding: .75rem; }
  .weekly-report h3 { margin-top: .7rem; }
  .weekly-report p:not(.meta) { color: var(--ink); }
  .weekly-report ul { margin: 0 0 .5rem; padding-left: 1.25rem; }
  .weekly-report .card { margin-bottom: .5rem; }
  .builder-comparison .cards { margin-bottom: .65rem; }
  details { margin: .35rem 0; }
  summary { cursor: pointer; padding: .3rem 0; color: var(--accent); }
  summary:focus-visible, select:focus-visible { outline: 2px solid var(--accent); outline-offset: .2rem; }
  select { max-width: 100%; margin: 0 0 .65rem; padding: .25rem; font: inherit; }
  .entries, .weeks { list-style: none; padding: 0; margin: 0; }
  .entries { font-size: .9375rem; }
  .entries li { border-bottom: 1px solid var(--line); padding: .3rem 0; }
  .meta { display: block; }
  .entries .meta { font-size: .8125rem; }
  .warning { color: var(--warning); }
  figure { margin: 0 0 .5rem; }
  figcaption { font-weight: 650; }
  .legend { display: flex; flex-wrap: wrap; gap: .2rem 1rem; margin-bottom: .6rem; color: var(--muted); font-size: .875rem; }
  .legend i, .week-heading i { display: inline-block; width: .7rem; height: .7rem; margin-right: .3em; border: 1px solid var(--accent); }
  .weeks li { margin-bottom: .3rem; }
  .week-heading { display: grid; grid-template-columns: minmax(3rem, .55fr) repeat(2, minmax(0, 1fr)); gap: .35rem; font-size: .875rem; line-height: 1.25; }
  .bar { display: flex; height: .55rem; margin-top: .2rem; background: var(--line); border-radius: .2rem; overflow: hidden; }
  .fill { flex: 0 0 var(--width); }
  .main { background: var(--accent); }
  .agent { background: repeating-linear-gradient(135deg, var(--accent) 0 2px, var(--card) 2px 5px); }
  table { width: 100%; border-collapse: collapse; font-size: .875rem; }
  th, td { text-align: left; vertical-align: top; padding: .25rem; }
  .weekly-table tbody + tbody { border-top: 1px solid var(--line); }
  .weekly-table tbody tr:first-child td { font-weight: 650; }
  table small { display: block; color: var(--muted); font-weight: normal; }
  .role + .role { margin-top: .75rem; }
  .setup-table { table-layout: fixed; line-height: 1.25; }
  .setup-table thead { font-size: .75rem; }
  .setup-table th:first-child { width: 55%; }
  .setup-table th:nth-child(2) { width: 12%; }
  .setup-table th, .setup-table td { padding: .2rem .25rem; border-bottom: 1px solid var(--line); }
  .setup-table th { vertical-align: middle; font-weight: 600; }
  .setup-table td { vertical-align: middle; font-size: .8125rem; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .setup-table .bar { height: .25rem; margin-top: .1rem; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  @media (forced-colors: active) {
    .main, .agent { forced-color-adjust: none; }
    .main { background: CanvasText; }
    .agent { background: repeating-linear-gradient(135deg, CanvasText 0 2px, Canvas 2px 5px); }
  }
  @media (min-width: 42rem) { main { padding: 1.5rem 2rem; } }
</style>
</head>
<body>
<main>
  <header><h1>Agent usage</h1></header>
  ${weeklyReports(reports)}
  <section class="builder-comparison"><h2>Comparison</h2>${builderComparison(comparisonFacts(tickets, ticketThreads, runs))}</section>
  <section>
    <h2>What stands out</h2>
    ${!runs.length && !results.length ? `<p>${empty}</p>` : ""}
    ${runs.length || collected.length ? highlights(runs, projects, collected, now) : ""}
  </section>
  <section><h2>Weekly usage</h2>${usage(runs, projects)}</section>
  <section>
    <h2>Model and thinking costs</h2>
    ${modelCosts(runs)}
  </section>
  <section><h2>Ticket outcomes</h2>${outcomes(results)}</section>
  <section><h2>Problems</h2>${problems(runs, results)}</section>
  <section><h2>Server collections</h2>${collectionStatus(collected)}</section>
</main>
</body>
</html>
`;
}
