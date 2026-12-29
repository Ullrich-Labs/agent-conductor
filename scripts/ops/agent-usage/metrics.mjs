export const day = 86_400_000;
export const week = 7 * day;

export function instant(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

export const elapsed = (start, end) => start !== null && end !== null && end >= start ? end - start : null;

export function monday(time) {
  if (time === null) return null;
  const midnight = Math.floor(time / day) * day;
  return midnight - ((new Date(midnight).getUTCDay() + 6) % 7) * day;
}

export function groupBy(items, getKey) {
  const groups = new Map();
  for (const item of items) {
    const group = getKey(item);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(item);
  }
  return groups;
}

export const key = (...parts) => JSON.stringify(parts);

// A ticket's agents can run on another server than its workflow, so look there when its own server has no such thread.
export function turnsOfThread(turns) {
  const own = groupBy(turns, ({ server, thread_id }) => key(server, thread_id));
  const anywhere = groupBy(turns, ({ thread_id }) => thread_id);
  return ({ server, thread_id }) => own.get(key(server, thread_id)) ?? anywhere.get(thread_id);
}

export const ticketKey = ({ number, repository, server, run_id }) =>
  number > 0 ? key(repository, repository ? null : server, number) : key(server, run_id);

export const label = (value) => value?.trim() || null;

export const sum = (values) => values.reduce((total, value) => total + value, 0);

export function measure(values, summarize) {
  const known = values.filter((value) => value !== null);
  return known.length ? summarize(known) : null;
}

export function completeSum(items, field) {
  return items.length && items.every((item) => item[field] !== null) ? sum(items.map((item) => item[field])) : null;
}

function tokenTotal(turn) {
  if (["partial", "unavailable"].includes(turn.usage_status)) return null;
  const parts = [turn.input_tokens, turn.output_tokens];
  return parts.every((part) => Number.isSafeInteger(part) && part >= 0) ? sum(parts) : null;
}

export function problem(status) {
  if (status === "failed") return "Failed";
  if (["interrupted", "cancelled", "canceled", "aborted"].includes(status)) return "Interrupted";
  return null;
}

export function totals(runs) {
  return {
    runs: runs.length,
    time: runs.length ? measure(runs.map(({ time }) => time), sum) : 0,
    tokens: runs.length ? measure(runs.map(({ tokens }) => tokens), sum) : 0,
  };
}

export function usageRuns(turns) {
  return turns.map((turn) => {
    const start = instant(turn.started_at);
    const end = instant(turn.completed_at);
    return { ...turn, start, end, time: elapsed(start, end), tokens: tokenTotal(turn) };
  });
}
