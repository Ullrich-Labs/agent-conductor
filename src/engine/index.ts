// The engine core (docs/design/engine.md): four pure functions. Plain data in, plain data out; no I/O, no clock,
// no random values. The loop (task 5) loads views from the database, calls these, and writes the changes.
//
//   apply(view, fact, now, policy)        one fact about a card or batch -> a list of changes
//   want(view, policy)                    what the card needs next and why it waits
//   assign(wants, slots, batches, policy) grants, impossible wants, stuck batches
//   due(openRuns, now)                    one DeadlinePassed fact per run that is over time

export { apply } from "./apply.ts";
export { assign } from "./assign.ts";
export { due } from "./due.ts";
export { want } from "./want.ts";
export { ATTEMPT_GRANTS, defaultPolicy, HOLD_RESOLUTIONS, launchKey, LINK_OPTIONS, NEED_OPTIONS } from "./policy.ts";
export type * from "./types.ts";
