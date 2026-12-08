import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { test } from "node:test";
import { reportWeeks } from "../src/insights/report-week.ts";

const hour = 3_600_000;
const day = 24 * hour;
const ny = "America/New_York";

test("a local date selects a week whose half-open boundaries follow daylight saving", () => {
  const spring = reportWeeks("2026-03-08", Date.UTC(2026, 11), ny);
  const autumn = reportWeeks("2026-11-01", Date.UTC(2026, 11), ny);
  ok(spring && autumn);
  deepStrictEqual(spring.week, {
    startDate: "2026-03-02", endDate: "2026-03-08",
    from: Date.UTC(2026, 2, 2, 5), until: Date.UTC(2026, 2, 9, 4), observedUntil: Date.UTC(2026, 2, 9, 4),
  });
  equal(spring.week.until - spring.week.from, 7 * day - hour);
  equal(autumn.week.until - autumn.week.from, 7 * day + hour);
  equal(autumn.previousWeek.observedUntil, autumn.week.from);
});

test("the default follows the configured local date and compares an in-progress week at the same elapsed time", () => {
  const now = Date.UTC(2026, 0, 5, 1, 30);
  const east = reportWeeks(null, now, "Asia/Kathmandu");
  const west = reportWeeks(null, now, ny);
  ok(east && west);
  equal(east.week.startDate, "2026-01-05");
  equal(east.week.from, Date.UTC(2026, 0, 4, 18, 15));
  equal(east.previousWeek.startDate, "2025-12-29");
  equal(west.week.startDate, "2025-12-29");
  for (const { week, previousWeek } of [east, west]) {
    equal(week.observedUntil, now);
    equal(previousWeek.observedUntil - previousWeek.from, now - week.from);
  }
});

test("partial weeks compare the same elapsed duration across clock changes", () => {
  const cases = [
    // Sunday 12:00 EDT. The prior week's comparison ends at 11:00 EST.
    ["2026-03-08", Date.UTC(2026, 2, 8, 16), Date.UTC(2026, 2, 8, 16), Date.UTC(2026, 2, 1, 16)],
    // Sunday 23:30 EST. The prior week has already used its full 168 hours at 23:00 EST in the selected week.
    ["2026-11-01", Date.UTC(2026, 10, 2, 4, 30), Date.UTC(2026, 10, 2, 4), Date.UTC(2026, 9, 26, 4)],
  ] as const;
  for (const [date, now, selectedCutoff, previousCutoff] of cases) {
    const report = reportWeeks(date, now, ny);
    ok(report);
    equal(report.week.observedUntil, selectedCutoff, date);
    equal(report.previousWeek.observedUntil, previousCutoff, date);
    equal(report.week.observedUntil - report.week.from, report.previousWeek.observedUntil - report.previousWeek.from, date);
  }
});

test("invalid calendar dates are refused", () => {
  const now = Date.UTC(2026, 11, 7);
  for (const date of ["", "2026-W50", "2026-2-01", "2026-02-29", "2026-04-31", "0000-01-01"]) {
    equal(reportWeeks(date, now, "UTC"), null, date);
  }
});

test("weeks with no elapsed time leave the prior week's available observations intact", () => {
  const cases = [
    [null, Date.UTC(2026, 11, 7), Date.UTC(2026, 11, 7)],
    ["2026-12-14", Date.UTC(2026, 11, 7, 12), Date.UTC(2026, 11, 7, 12)],
    ["2026-12-28", Date.UTC(2026, 11, 7), Date.UTC(2026, 11, 21)],
  ] as const;
  for (const [date, now, previousCutoff] of cases) {
    const report = reportWeeks(date, now, "UTC");
    ok(report);
    equal(report.week.observedUntil, report.week.from);
    equal(report.previousWeek.observedUntil, previousCutoff);
  }
});
