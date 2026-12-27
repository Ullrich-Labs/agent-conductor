const day = 86_400_000;
const week = 7 * day;
const overdueAfter = 2 * day;
const integer = new Intl.NumberFormat("en", { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });
const timestamp = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const roles = new Map([["build", "Build"], ["review", "Review"], ["other", "Other work"]]);
const ticketStatuses = new Map([
  ["completed", "Finished"], ["succeeded", "Finished"], ["running", "In progress"], ["pending", "Pending"],
  ["queued", "Queued"], ["waiting", "Waiting"], ["paused", "Paused"],
]);

const escape = (value) => String(value).replace(/[&<>"']/g, (ch) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[ch]);
const label = (value) => value?.trim() || null;
const count = (n, noun) => `${integer.format(n)} ${noun}${n === 1 ? "" : "s"}`;
const percent = (part, whole) => `${decimal.format(100 * part / whole)}%`;
function instant(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

const elapsed = (start, end) => start !== null && end !== null && end >= start ? end - start : null;
const when = (time) => time === null ? "Unknown date" : `${timestamp.format(time)} UTC`;
const key = (...parts) => JSON.stringify(parts);
const sum = (values) => values.reduce((total, value) => total + value, 0);

function duration(ms) {
  const seconds = ms / 1000;
  if (seconds < 60) return `${decimal.format(seconds)} s`;
  if (seconds < 3600) return `${decimal.format(seconds / 60)} min`;
  return `${decimal.format(seconds / 3600)} h`;
}

function monday(time) {
  if (time === null) return null;
  const midnight = Math.floor(time / day) * day;
  return midnight - ((new Date(midnight).getUTCDay() + 6) % 7) * day;
}

function groupBy(items, getKey) {
  const groups = new Map();
  for (const item of items) {
    const group = getKey(item);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(item);
  }
  return groups;
}

function compareNewest(left, right) {
  return (right ?? -Infinity) - (left ?? -Infinity) || 0;
}

function median(values) {
  const ordered = values.toSorted((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

function measure(values, format, summarize) {
  const known = values.filter((value) => value !== null);
  const missing = values.length - known.length;
  if (!known.length && values.length) return `Unknown (${integer.format(missing)} missing)`;
  return format(summarize(known)) + (missing ? ` (${integer.format(missing)} unknown)` : "");
}

function completeSum(items, field) {
  return items.length && items.every((item) => item[field] !== null) ? sum(items.map((item) => item[field])) : null;
}

function tokenTotal(turn) {
  if (["partial", "unavailable"].includes(turn.usage_status)) return null;
  const parts = [turn.input_tokens, turn.output_tokens];
  return parts.every((part) => Number.isSafeInteger(part) && part >= 0) ? sum(parts) : null;
}

function problem(status) {
  if (status === "failed") return "Failed";
  if (["interrupted", "cancelled", "canceled", "aborted"].includes(status)) return "Interrupted";
  return null;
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

function highlights(turns, collections, now) {
  const sentences = [];
  const end = monday(now);
  const latest = end - week;
  const first = latest - 4 * week;
  const current = turns.filter(({ start }) => start !== null && start >= latest && start < end);
  const previous = turns.filter(({ start }) => start !== null && start >= first && start < latest);
  if (turns.some(({ start }) => start !== null && start < first + week) && previous.length) {
    const changes = [
      ["Recorded runs", current.length, previous.length],
      ["Recorded run time", completeSum(current, "time"), completeSum(previous, "time")],
      ["Recorded tokens", completeSum(current, "tokens"), completeSum(previous, "tokens")],
    ].filter(([, after, before]) => after !== null && before > 0)
      .map(([name, after, before]) => ({ name, change: after / (before / 4) - 1 }))
      .sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
    const biggest = changes[0];
    if (biggest && Math.abs(biggest.change) >= 0.01) {
      sentences.push(`${biggest.name} ${biggest.change > 0 ? "rose" : "fell"} ${percent(Math.abs(biggest.change), 1)} last week compared with the prior four-week average (${count(current.length, "run")} last week, ${count(previous.length, "run")} before).`);
    }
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

function weekly(turns) {
  const groups = groupBy(turns, ({ start }) => monday(start));
  const newest = [...groups.keys()].sort(compareNewest);
  return newest.map((start, index) => {
    const runs = groups.get(start);
    const split = [
      ["Main threads", 0], ["Agents they started", 1], ["Unknown origin", null],
    ].map(([title, origin]) => {
      const subset = runs.filter(({ agent_started }) => (agent_started ?? null) === origin);
      if (origin === null && !subset.length) return "";
      const share = (field) => {
        const all = sum(runs.map((run) => run[field]));
        return all ? ` · ${percent(sum(subset.map((run) => run[field])), all)} of known ${field}` : "";
      };
      return `<div><h4>${title}</h4>${stats([
        ["Runs", `${integer.format(subset.length)} · ${percent(subset.length, runs.length)}`],
        ["Time", measure(subset.map(({ time }) => time), duration, sum) + share("time")],
        ["Tokens", measure(subset.map(({ tokens }) => tokens), integer.format, sum) + share("tokens")],
      ])}</div>`;
    }).join("");
    return `<details class="card"${index === 0 ? " open" : ""}>
      <summary><strong>${start === null ? "Unknown week" : `Week of ${date.format(start)}`}</strong> · ${count(runs.length, "run")}
      · Time ${measure(runs.map(({ time }) => time), duration, sum)}
      · Tokens ${measure(runs.map(({ tokens }) => tokens), integer.format, sum)}</summary>
      <div class="split">${split}</div>
    </details>`;
  }).join("");
}

function usage(turns) {
  if (!turns.length) return "<p>No runs collected yet.</p>";
  const projects = [...groupBy(turns, ({ project_title }) => label(project_title))]
    .sort(([left], [right]) => (left ?? "Unknown project").localeCompare(right ?? "Unknown project"));
  return `<p>Weeks with runs are shown. Weeks start on Monday (UTC). Time adds up run lengths. Shares use recorded time and tokens.</p>
    ${weekly(turns)}
    <h3>By project</h3>
    ${projects.map(([title, rows]) => `<details class="project"><summary>${escape(title ?? "Unknown project")} · ${count(rows.length, "run")}</summary>${weekly(rows)}</details>`).join("")}`;
}

function modelCosts(turns) {
  const knownThreads = turns.filter(({ thread_id }) => thread_id);
  const withoutThread = turns.length - knownThreads.length;
  const groups = groupBy(knownThreads, ({ role, model, thinking_level }) => key(roles.get(role) ?? "Unknown role", label(model), label(thinking_level)));
  const cards = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([group, rows]) => {
    const [role, model, thinking] = JSON.parse(group);
    const threads = [...groupBy(rows, ({ server, thread_id }) => key(server, thread_id)).values()];
    return `<article class="card">
      <h3>${escape(role)} · ${escape(setupName(model, thinking))}</h3>
      <p>${count(threads.length, "thread")}</p>
      ${stats([
        ["Median time", measure(threads.map((runs) => completeSum(runs, "time")), duration, median)],
        ["Median tokens", measure(threads.map((runs) => completeSum(runs, "tokens")), integer.format, median)],
      ])}
    </article>`;
  }).join("");
  return `<p>Each thread counts once per setup it used. Medians use complete measurements.</p>
    ${withoutThread ? `<p>Unknown thread for ${count(withoutThread, "run")}.</p>` : ""}
    ${cards ? `<div class="cards">${cards}</div>` : "<p>No thread costs available yet.</p>"}`;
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
    const identity = ticket.number > 0 ? key(ticket.repository, ticket.repository ? null : ticket.server, ticket.number) : run;
    return {
      ...ticket, identity, model, thinking, mixed: varied(0) || varied(1),
      title: label(ticket.title) ?? "Untitled ticket", date: end ?? start, time: elapsed(start, end),
      tokens: [...threads].every((thread) => byThread.has(thread)) ? completeSum(runs, "tokens") : null,
    };
  }).sort((a, b) => compareNewest(a.date, b.date));
}

function ticketSetup(ticket) {
  return ticket.mixed ? "Multiple build setups" : setupName(ticket.model, ticket.thinking);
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
        ["Later bugs", measure(distinct.map((runs) => runs.find(({ later_bug_count }) => later_bug_count != null)?.later_bug_count ?? null), integer.format, sum)],
        ["Median elapsed time", measure(rows.map(({ time }) => time), duration, median)],
        ["Median run tokens", measure(rows.map(({ tokens }) => tokens), integer.format, median)],
      ])}
    </article>`;
  }).join("");
  const recent = tickets.slice(0, 10).map((ticket) => `<li>
    <strong>${escape(ticket.title)}</strong>
    <span class="meta">${workflowStatus(ticket.status)} · ${escape(ticketSetup(ticket))} · ${when(ticket.date)}</span>
  </li>`).join("");
  return `<p>Tickets are grouped by build setup. Elapsed time includes waits; tokens cover all linked threads.</p>
    <div class="cards">${cards}</div>
    <h3>Recent tickets</h3>
    <ul class="entries">${recent}</ul>`;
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
  return entries.length ? `<ul class="entries">${entries.map(({ date, title, detail }) => `<li>
    <strong>${escape(title)}</strong><span class="meta">${detail} · ${when(date)}</span>
  </li>`).join("")}</ul>` : "<p>No problems recorded.</p>";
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

export function renderPage({ turns = [], tickets = [], ticketThreads = [], collections = [], serverNames = [], storeMissing = false, now }) {
  const runs = turns.map((turn) => {
    const start = instant(turn.started_at);
    const end = instant(turn.completed_at);
    return { ...turn, start, end, time: elapsed(start, end), tokens: tokenTotal(turn) };
  });
  const collected = collectionFacts(collections, serverNames, now);
  const results = ticketFacts(tickets, ticketThreads, runs);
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
  body { margin: 0; background: var(--paper); color: var(--ink); font: 1rem/1.5 system-ui, sans-serif; overflow-wrap: anywhere; }
  main { max-width: 58rem; margin: auto; padding: 1rem; }
  header { padding: 1rem 0; }
  h1, h2, h3, h4, p { margin: 0 0 .5rem; }
  h1 { font-size: 2rem; }
  h2 { font-size: 1.35rem; }
  h3 { font-size: 1.08rem; }
  h4 { font-size: 1rem; }
  section { border-top: 1px solid var(--line); padding: 1.25rem 0; }
  section > p, .meta { color: var(--muted); }
  .cards, .split, .stats { display: grid; gap: .65rem; }
  .cards { grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr)); }
  .split { grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); margin-top: .75rem; }
  .stats { grid-template-columns: repeat(auto-fit, minmax(min(100%, 7.5rem), 1fr)); margin: 0; }
  .stats dt, .meta { font-size: .875rem; }
  .stats dd { margin: 0; font-weight: 650; font-variant-numeric: tabular-nums; }
  .card, .project { min-width: 0; background: var(--card); border: 1px solid var(--line); border-radius: .65rem; padding: .75rem; }
  details { margin: .5rem 0; }
  summary { cursor: pointer; min-height: 1.5rem; color: var(--accent); }
  summary:focus-visible { outline: 2px solid var(--accent); outline-offset: .2rem; }
  .entries { list-style: none; padding: 0; margin: 0; }
  .entries li { border-bottom: 1px solid var(--line); padding: .55rem 0; }
  .meta { display: block; }
  .warning { color: var(--warning); }
  @media (min-width: 42rem) { main { padding: 1.5rem 2rem; } }
</style>
</head>
<body>
<main>
  <header><h1>Agent usage</h1></header>
  <section>
    <h2>What stands out</h2>
    ${!runs.length && !results.length ? `<p>${empty}</p>` : ""}
    ${runs.length || collected.length ? highlights(runs, collected, now) : ""}
  </section>
  <section><h2>Weekly usage</h2>${usage(runs)}</section>
  <section>
    <h2>Model and thinking costs</h2>
    <p>Tasks differ, so usage differences cannot tell you which model is better.</p>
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
