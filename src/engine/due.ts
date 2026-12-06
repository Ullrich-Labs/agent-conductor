// due(openRuns, now): one DeadlinePassed fact per open run that is over time (engine.md section 2).
// The only function that compares a clock value with a stored time.

import { isOpen } from "./want.ts";
import type { DeadlinePassed, DueRun, Ms } from "./types.ts";

export function due(openRuns: readonly DueRun[], now: Ms): DeadlinePassed[] {
  return openRuns
    .filter((r) => isOpen(r.state) && r.deadline_at !== null && r.deadline_at <= now)
    .sort((a, b) => a.deadline_at! - b.deadline_at! || a.id - b.id)
    .map((r) => ({ type: "DeadlinePassed", run_id: r.id, deadline_at: r.deadline_at! }));
}
