import { deepStrictEqual, equal, throws } from "node:assert/strict";
import { test } from "node:test";

import { summarizeActivity } from "../src/insights/activity.ts";

const empty = { intervals: [], runs: [], findings: [], ownerActions: [] };

test("activity clips card and run time to the window and counts each timed card once", () => {
  const result = summarizeActivity({ from: 10, until: 30 }, {
    ...empty,
    intervals: [
      { card_id: 1, stage: "working", waiting_on: "agent", entered_at: 0, left_at: 18 },
      { card_id: 1, stage: "review", waiting_on: "slot", entered_at: 18, left_at: 23 },
      { card_id: 1, stage: "review", waiting_on: "agent", entered_at: 23, left_at: null },
      { card_id: 2, stage: "review", waiting_on: "owner", entered_at: 13, left_at: 32 },
      { card_id: 3, stage: "done", waiting_on: "nothing", entered_at: 15, left_at: null },
      { card_id: 4, stage: "dropped", waiting_on: "nothing", entered_at: 0, left_at: null },
      { card_id: 5, stage: "working", waiting_on: "agent", entered_at: 30, left_at: null },
      { card_id: 6, stage: "fix", waiting_on: "agent", entered_at: 2, left_at: 10 },
    ],
    runs: [
      { kind: "work", started_at: 6, ended_at: 18 },
      { kind: "review", started_at: 23, ended_at: null },
      { kind: "review", started_at: null, ended_at: 18 },
    ],
  });

  equal(result.timedCards, 2);
  equal(result.timedRuns, 2);
  deepStrictEqual(result.cardTimeMs, { agent: 15, slot: 5, dependency: 0, owner: 17, gate: 0, merge: 0, nothing: 0 });
  deepStrictEqual(result.runTimeMs, { work: 8, review: 7, fix: 0, gate: 0, merge: 0, triage: 0 });
});

test("consecutive windows count findings, decisions and fix starts once", () => {
  const facts: Parameters<typeof summarizeActivity>[1] = {
    ...empty,
    findings: [
      { severity: "major", created_at: 10 },
      { severity: "minor", created_at: 20 },
      { severity: "nit", created_at: 30 },
    ],
    ownerActions: [
      { needs_owner_id: 11, at: 10 },
      { needs_owner_id: 12, at: 20 },
      { needs_owner_id: null, at: 21 },
      { needs_owner_id: 14, at: 30 },
    ],
    runs: [
      { kind: "fix", started_at: 10, ended_at: 15 },
      { kind: "fix", started_at: 20, ended_at: 30 },
      { kind: "fix", started_at: 30, ended_at: null },
      { kind: "fix", started_at: null, ended_at: 12 },
      { kind: "work", started_at: 15, ended_at: 17 },
    ],
  };

  const first = summarizeActivity({ from: 10, until: 20 }, facts);
  const second = summarizeActivity({ from: 20, until: 30 }, facts);
  equal(first.fixAttemptsStarted, 1);
  equal(second.fixAttemptsStarted, 1);
  equal(first.ownerDecisions, 1);
  equal(second.ownerDecisions, 1);
  deepStrictEqual(first.reviewFindings, { blocker: 0, major: 1, minor: 0, nit: 0 });
  deepStrictEqual(second.reviewFindings, { blocker: 0, major: 0, minor: 1, nit: 0 });
});

test("empty activity keeps an explicit zero sample and invalid windows are rejected", () => {
  const result = summarizeActivity({ from: 10, until: 20 }, empty);
  equal(result.timedCards, 0);
  equal(result.timedRuns, 0);
  equal(result.ownerDecisions, 0);
  equal(result.fixAttemptsStarted, 0);
  throws(() => summarizeActivity({ from: 20, until: 20 }, empty), RangeError);
  throws(() => summarizeActivity({ from: 20, until: 10 }, empty), RangeError);
  throws(() => summarizeActivity({ from: 10, until: Infinity }, empty), RangeError);
});
