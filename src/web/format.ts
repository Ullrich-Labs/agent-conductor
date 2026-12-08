// Formatting only (section 5: the screens format times in the given time zone and show elapsed times).

import type { Ms, TriageAdvice } from "../now/contract.ts";

const clocks = new Map<string, Intl.DateTimeFormat>();

/** "14:06" in the snapshot's time zone. */
export function clock(time: Ms, timezone: string): string {
  let format = clocks.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: timezone });
    clocks.set(timezone, format);
  }
  return format.format(time);
}

/** "40 s", "18 min", "2 h 5 min". Negative spans show as 0 s. */
export function span(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Links come from the server; only http(s) URLs and same-origin paths are followed. Anything else
 * (javascript:, data:, protocol-relative //host) renders as a disabled control.
 */
export function safeHref(href: string | null): string | null {
  if (href === null) return null;
  const value = href.trim();
  if (/^https?:\/\/[^\s]+$/i.test(value)) return value;
  if (/^\/(?![/\\])[^\s]*$/.test(value)) return value;
  return null;
}

const dates = new Map<string, Intl.DateTimeFormat>();

/** "10 Mar 14:06" in the given time zone. */
export function dateTime(time: Ms, timezone: string): string {
  let format = dates.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: timezone });
    dates.set(timezone, format);
  }
  return format.format(time).replace(",", "");
}

const triageLabels: Record<TriageAdvice["category"], string> = {
  change_defect: "Defect in the change",
  flaky_or_infrastructure: "Flaky test or infrastructure",
  environment: "Environment problem",
  test_update: "Test needs an update",
  unknown: "Unknown",
};

export function renderTriageAdvice(advice: TriageAdvice): string {
  return `<p><strong>${triageLabels[advice.category]}</strong> · ${escapeHtml(advice.reason)}
    <br><strong>Suggested next step</strong> · ${escapeHtml(advice.next_step)}</p>`;
}
