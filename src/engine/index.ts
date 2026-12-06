// The engine core (docs/design/engine.md): four pure functions. Plain data in, plain data out; no I/O, no clock,
// no random values. The loop (task 5) loads views from the database, calls these, and writes the changes.
//
//   apply(view, fact, now, policy)        one fact about a card or batch -> a list of changes
//   want(view, policy)                    what the card needs next and why it waits
//   assign(wants, slots, batches, policy) grants, impossible wants, stuck batches
//   due(openRuns, now)                    one DeadlinePassed fact per run that is over time
//
// Each function also accepts the camelCase contract of the independent rule tests (test/engine-rules/), told apart
// by the policy (or, for `due`, the run) it is given; ./contract.ts translates it. The engine's own shapes are in
// ./types.ts.

import { apply as applyEngine } from "./apply.ts";
import { assign as assignEngine } from "./assign.ts";
import * as contract from "./contract.ts";
import type * as C from "./contract-types.ts";
import { due as dueEngine } from "./due.ts";
import type { ApplyResult, AssignResult, BatchLoad, DueRun, Fact, Ms, Policy, SlotInfo, View, Want } from "./types.ts";
import { want as wantEngine } from "./want.ts";

export function apply(view: View, fact: Fact, now: Ms, policy: Policy): ApplyResult;
export function apply(view: C.CardView, fact: C.Fact, now: number, policy: C.Policy): C.ApplyResult;
export function apply(view: View | C.CardView, fact: Fact | C.Fact, now: number, policy: Policy | C.Policy): ApplyResult | C.ApplyResult {
  return contract.isContractPolicy(policy)
    ? contract.apply(view as C.CardView, fact as C.Fact, now, policy)
    : applyEngine(view as View, fact as Fact, now, policy);
}

export function want(view: View, policy: Policy): Want;
export function want(view: C.CardView, policy: C.Policy): C.Want;
export function want(view: View | C.CardView, policy: Policy | C.Policy): Want | C.Want {
  return contract.isContractPolicy(policy) ? contract.want(view as C.CardView, policy) : wantEngine(view as View, policy);
}

export function assign(wants: readonly Want[], slots: readonly SlotInfo[], batches: readonly BatchLoad[], policy: Policy): AssignResult;
export function assign(
  wants: readonly C.Want[],
  slots: readonly C.SlotSnapshot[],
  batches: readonly C.BatchSnapshot[],
  policy: C.Policy,
): C.AssignResult;
export function assign(
  wants: readonly (Want | C.Want)[],
  slots: readonly (SlotInfo | C.SlotSnapshot)[],
  batches: readonly (BatchLoad | C.BatchSnapshot)[],
  policy: Policy | C.Policy,
): AssignResult | C.AssignResult {
  return contract.isContractPolicy(policy)
    ? contract.assign(wants as C.Want[], slots as C.SlotSnapshot[], batches as C.BatchSnapshot[], policy)
    : assignEngine(wants as Want[], slots as SlotInfo[], batches as BatchLoad[], policy);
}

export function due(openRuns: readonly DueRun[], now: Ms): ReturnType<typeof dueEngine>;
export function due(openRuns: readonly C.DueRun[], now: number): C.DeadlinePassedFact[];
export function due(openRuns: readonly (DueRun | C.DueRun)[], now: number): ReturnType<typeof dueEngine> | C.DeadlinePassedFact[] {
  const first = openRuns[0];
  return first !== undefined && "runId" in first ? contract.due(openRuns as C.DueRun[], now) : dueEngine(openRuns as DueRun[], now);
}

export { ATTEMPT_GRANTS, defaultPolicy, HOLD_RESOLUTIONS, launchKey, LINK_OPTIONS, NEED_OPTIONS } from "./policy.ts";
export type * from "./types.ts";
