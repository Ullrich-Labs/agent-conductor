import { completeSum, groupBy, instant, key, problem, sum, ticketKey } from "./metrics.mjs";

const minimum = 10;
const sizes = ["small", "medium", "large"];
const active = new Set(["running", "pending", "queued", "waiting", "paused"]);
const threadKey = ({ server, thread_id }) => key(server, thread_id);
const runKey = ({ server, run_id }) => key(server, run_id);

function assignment({ setup }) {
  try {
    const { model, effort, roster } = JSON.parse(setup);
    const name = `${model} · ${effort}`;
    if (typeof model === "string" && typeof effort === "string" && Array.isArray(roster)
      && roster.length > 1 && roster.every((entry) => typeof entry === "string")
      && new Set(roster).size === roster.length && roster.includes(name)) {
      return { name, roster };
    }
  } catch {
    // Missing or unreadable assignments are counted separately.
  }
  return null;
}

function summarizeTicket(rows, threadsByRun, turnsByThread) {
  const start = (row) => instant(row.started_at) ?? instant(row.ended_at) ?? -Infinity;
  const [latest] = rows.sort((a, b) => start(b) - start(a));
  const merged = rows.some(({ status }) => status === "completed" || status === "succeeded");
  const stopped = latest.status === "stopped" || problem(latest.status) !== null;
  const outcome = merged ? "merged" : stopped ? "stoppedOrFailed"
    : active.has(latest.status) ? "active" : "unknown";
  const threads = rows.map((row) => (threadsByRun.get(runKey(row)) ?? []).map(threadKey));
  const recorded = threads.every((links) => !links.length || (
    links.some((thread) => turnsByThread.get(thread)?.some(({ role }) => role === "build"))
    && links.every((thread) => turnsByThread.has(thread))
  ));
  const builderTurns = recorded ? [...new Set(threads.flat())]
    .flatMap((thread) => turnsByThread.get(thread)).filter(({ role }) => role === "build") : [];
  const builderCost = (field) => recorded && !builderTurns.length ? 0 : completeSum(builderTurns, field);
  const repairs = rows.map(({ repair_count }) => repair_count);
  return {
    outcome,
    size: latest.size,
    repairs: repairs.every(Number.isInteger) ? sum(repairs) : null,
    laterBugs: rows.find(({ later_bug_count }) => later_bug_count != null)?.later_bug_count ?? null,
    timeMs: builderCost("time"),
    tokens: builderCost("tokens"),
  };
}

function distribution(tickets, field) {
  const values = tickets.map((ticket) => ticket[field]).filter((value) => value !== null).sort((a, b) => a - b);
  const percentile = (fraction) => {
    if (!values.length) return null;
    const index = (values.length - 1) * fraction;
    const lo = Math.floor(index);
    return values[lo] + (values[Math.ceil(index)] - values[lo]) * (index - lo);
  };
  return {
    known: values.length, unknown: tickets.length - values.length,
    q1: percentile(0.25), median: percentile(0.5), q3: percentile(0.75),
  };
}

function summarizeSetup(name, tickets) {
  const finished = tickets.filter(({ outcome }) => outcome === "merged" || outcome === "stoppedOrFailed");
  const count = (predicate) => tickets.filter(predicate).length;
  const unknownRepairs = count(({ repairs }) => repairs === null);
  const unknownLaterBugs = count(({ laterBugs }) => laterBugs === null);
  return {
    name, started: tickets.length, finished: finished.length,
    merged: count(({ outcome }) => outcome === "merged"),
    stoppedOrFailed: count(({ outcome }) => outcome === "stoppedOrFailed"),
    unknownOutcome: count(({ outcome }) => outcome === "unknown"),
    repairs: tickets.length > 0 && unknownRepairs === tickets.length ? null
      : sum(tickets.map(({ repairs }) => repairs).filter((repairs) => repairs !== null)),
    unknownRepairs, unknownLaterBugs,
    ticketsWithLaterBugs: tickets.length > 0 && unknownLaterBugs === tickets.length ? null
      : count(({ laterBugs }) => laterBugs > 0),
    sizes: Object.fromEntries([...sizes, "unknown"].map((size) => [
      size, count((ticket) => (sizes.includes(ticket.size) ? ticket.size : "unknown") === size),
    ])),
    timeMs: distribution(finished, "timeMs"),
    tokens: distribution(finished, "tokens"),
  };
}

function sentence(setups) {
  const needed = setups.flatMap(({ name, finished, timeMs, tokens }) => {
    const counts = timeMs.known === finished && tokens.known === finished
      ? [[finished, "finished ticket"]]
      : [[timeMs.known, "building time measurement"], [tokens.known, "token count"]];
    return counts
      .filter(([known]) => known < minimum)
      .map(([known, metric]) => {
        const missing = minimum - known;
        return `${missing} more ${metric}${missing === 1 ? "" : "s"} for ${name}`;
      });
  });
  if (needed.length) return `Too early to tell (${needed.join(", ")}).`;

  const differences = [];
  for (const [i, left] of setups.entries()) {
    for (const right of setups.slice(i + 1)) {
      for (const [field, description] of [["timeMs", "shorter building times"], ["tokens", "fewer tokens"]]) {
        if (left[field].q3 < right[field].q1) differences.push(`${left.name} had ${description} than ${right.name}`);
        if (right[field].q3 < left[field].q1) differences.push(`${right.name} had ${description} than ${left.name}`);
      }
    }
  }
  return differences.length ? `The middle halves show that ${differences.join(" and ")}.`
    : "No clear difference in building time or tokens.";
}

export function comparisonFacts(tickets, links, turns) {
  const eligible = groupBy(tickets.filter(({ compared, risky }) => compared === 1 && risky !== 1), ticketKey);
  const turnsByThread = groupBy(turns, threadKey);
  const threadsByRun = groupBy(links, runKey);
  const cohorts = new Map();
  let unknownSetup = 0;
  for (const rows of eligible.values()) {
    const setups = groupBy(rows.map(assignment), (setup) => JSON.stringify(setup));
    const chosen = setups.size === 1 ? setups.values().next().value[0] : null;
    if (!chosen) {
      unknownSetup++;
      continue;
    }
    const { name, roster } = chosen;
    const id = key(...roster);
    if (!cohorts.has(id)) cohorts.set(id, new Map(roster.map((entry) => [entry, []])));
    cohorts.get(id).get(name).push(summarizeTicket(rows, threadsByRun, turnsByThread));
  }
  return {
    unknownSetup,
    comparisons: [...cohorts.values()].map((cohort) => {
      const setups = [...cohort].map(([name, rows]) => summarizeSetup(name, rows));
      return { sentence: sentence(setups), setups };
    }),
  };
}
