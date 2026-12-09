const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

export interface ReportWeek {
  startDate: string;
  endDate: string;
  from: number;
  until: number;
  observedUntil: number;
}

function dateKey(day: number): string {
  return new Date(day).toISOString().split("T")[0];
}

function selectableDateKey(day: number): string | null {
  const year = new Date(day).getUTCFullYear();
  return year >= 1 && year <= 9999 ? dateKey(day) : null;
}

// Use a UTC day number for calendar arithmetic, then resolve each boundary in the configured zone.
function localCalendarDay(at: number, calendar: Intl.DateTimeFormat): number {
  const parts = calendar.formatToParts(at);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value;
  const year = Number(get("year"));
  const date = new Date(0);
  return date.setUTCFullYear(get("era") === "BC" ? 1 - year : year, Number(get("month")) - 1, Number(get("day")));
}

function localDayStart(day: number, calendar: Intl.DateTimeFormat): number {
  // The first instant on or after the calendar day also works when the zone skips midnight.
  let earlier = day - 2 * DAY_MS;
  let later = day + 2 * DAY_MS;
  while (later - earlier > 1) {
    const middle = Math.floor((earlier + later) / 2);
    if (localCalendarDay(middle, calendar) < day) earlier = middle;
    else later = middle;
  }
  return later;
}

/** A chosen local date selects its Monday-to-Sunday week. Bounds in epoch milliseconds are half-open. */
export function reportWeeks(date: string | null, now: number, timezone: string) {
  const calendar = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, calendar: "iso8601", numberingSystem: "latn", year: "numeric", month: "numeric", day: "numeric", era: "short",
  });
  let day: number;
  if (date === null) {
    day = localCalendarDay(now, calendar);
  } else {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || date.startsWith("0000")) return null;
    day = Date.parse(`${date}T00:00:00Z`);
    if (!Number.isFinite(day) || dateKey(day) !== date) return null;
  }

  const monday = day - ((new Date(day).getUTCDay() + 6) % 7) * DAY_MS;
  const previousMonday = monday - WEEK_MS;
  const nextMonday = monday + WEEK_MS;
  const from = localDayStart(monday, calendar);
  const until = localDayStart(nextMonday, calendar);
  const previousFrom = localDayStart(previousMonday, calendar);
  let observedUntil = Math.max(from, Math.min(now, until));
  let previousObservedUntil = Math.max(previousFrom, Math.min(now, from));
  if (from < now && now < until) {
    // Compare equal elapsed time from each Monday. A clock change can make either span shorter.
    const sharedElapsed = Math.min(observedUntil - from, previousObservedUntil - previousFrom);
    observedUntil = from + sharedElapsed;
    previousObservedUntil = previousFrom + sharedElapsed;
  }
  const week: ReportWeek = { startDate: dateKey(monday), endDate: dateKey(monday + 6 * DAY_MS), from, until, observedUntil };
  const previousWeek: ReportWeek = {
    startDate: dateKey(previousMonday), endDate: dateKey(monday - DAY_MS),
    from: previousFrom, until: from, observedUntil: previousObservedUntil,
  };
  return {
    week, previousWeek,
    navigation: { previousDate: selectableDateKey(previousMonday), nextDate: selectableDateKey(nextMonday) },
  };
}
