// Scripted behaviour of the sample server, kept apart from HTTP so tests can drive it: the live day
// of the scenario "normal", and the replies to posts. These are sample scripts, not engine rules.

import { OPEN_RUN_STATES, type WaitReason } from "../../../src/now/contract.ts";
import { healthDegraded, runOverdue, waitLonger, workFinishes } from "./fixtures.ts";
import { addActivity, waitingOnFor, type WBatch, type WCard, type World } from "./world.ts";

export type Write = (world: World) => void;

const card = (w: World, id: number) => w.cards.find((c) => c.id === id)!;
const isOpen = (c: WCard) => c.runs.some((r) => OPEN_RUN_STATES.includes(r.state));

/** The live day of the scenario "normal": one write per step; after the last one the server restarts. */
export const LIVE_SCRIPT: readonly Write[] = [
  (w) => { // #437 starts running
    const c = card(w, 114);
    const run = c.runs[0];
    run.state = "running";
    run.startedAt = w.now;
    c.past.push([c.stage, waitingOnFor(c.reason), c.since]);
    c.reason = "agent_working";
    c.since = w.now;
    addActivity(w, 114, "#437 work started on vm-1");
  },
  workFinishes,
  healthDegraded,
  runOverdue,
  (w) => { w.runtimes = [{ name: "T3 Code", state: "connected", checkedAt: w.now }]; addActivity(w, null, "T3 Code connected again"); },
  waitLonger,
];

export interface Reply { status: number; write: Write | null }

function settleCard(w: World, c: WCard, optionId: string): void {
  if (w.needs.some((n) => n.cardId === c.id)) return;
  c.past.push([c.stage, waitingOnFor(c.reason), c.since]);
  c.since = w.now;
  c.line = null;
  const open = c.runs.find((r) => OPEN_RUN_STATES.includes(r.state));
  if (optionId === "drop") {
    for (const r of c.runs) if (OPEN_RUN_STATES.includes(r.state)) { r.state = "cancelled"; r.endedAt = w.now; r.deadlineAt = null; }
    c.stage = "dropped";
    c.closedAt = w.now;
    c.hold = "none";
    c.reason = "none";
    if (c.batch) c.batch.state = "finished";
  } else if (optionId === "hold" || optionId === "cancel_hold") {
    c.hold = "blocked";
    c.holdReason = "held by you";
    c.reason = "held";
  } else {
    c.hold = "none";
    c.reason = open === undefined ? "no_free_slot"
      : open.cancelRequestedAt !== null ? "cancel_pending" : open.state === "unknown" ? "run_unclear"
        : open.state === "running" ? "agent_working" : "run_starting";
    c.waitText = open === undefined ? "Waits for a free slot (scripted reply in sample mode)." : null;
  }
}

/** POST /api/needs/{id}/decide. Checks the request against the current world. */
export function decideReply(world: World, labels: Map<string, string>, needId: number, optionId: string): Reply {
  const need = world.needs.find((n) => n.id === needId);
  if (!need) return { status: 404, write: null };
  const label = labels.get(optionId);
  if (label === undefined) return { status: 400, write: null };
  return {
    status: 202,
    write: (w) => {
      w.needs = w.needs.filter((n) => n.id !== needId);
      if (need.cardId !== null) {
        const c = card(w, need.cardId);
        settleCard(w, c, optionId);
        addActivity(w, c.id, `#${c.number} you chose: ${label.toLowerCase()}`);
      } else {
        addActivity(w, null, `You chose: ${label.toLowerCase()}`);
      }
    },
  };
}

/** Reasons that mean "wants a run, the batch or the scheduler does not allow it yet" (section 4.4). */
const WAITS_ON_BATCH = new Set<WaitReason>(["batch_draft", "batch_paused", "batch_limit", "no_free_slot"]);

/** After a batch state change, the queued cards that wait on the batch wait for the new reason. */
function rewaitQueued(w: World, b: WBatch): void {
  const members = w.cards.filter((c) => c.batch?.id === b.id && (c.batch.state === "queued" || c.batch.state === "active"));
  const openRuns = members.filter(isOpen).length;
  for (const c of members) {
    if (c.batch!.state !== "queued" || !WAITS_ON_BATCH.has(c.reason)) continue;
    const reason: WaitReason = b.state === "paused" ? "batch_paused" : b.state === "draft" ? "batch_draft"
      : openRuns >= b.parallelLimit ? "batch_limit" : "no_free_slot";
    if (reason === c.reason) continue;
    c.reason = reason;
    c.waitText = reason === "no_free_slot" ? "Waits for a free slot (scripted reply in sample mode)." : null;
    c.line = null;
  }
}

/** A queued card leaves its batch; one that waited on the batch now waits for a batch (not_in_batch). */
function unqueue(c: WCard): void {
  c.batch!.state = "removed";
  if (WAITS_ON_BATCH.has(c.reason)) {
    c.reason = "not_in_batch";
    c.waitText = null;
    c.line = null;
  }
}

/** POST /api/batches/{id}/command, including { command: "remove", cardId }. */
export function commandReply(world: World, batchId: number, name: string, cardId: number | undefined): Reply {
  const batch = world.batches.find((b) => b.id === batchId);
  if (!batch) return { status: 404, write: null };
  const allowedByState: Record<WBatch["state"], string[]> = {
    draft: ["start"], running: ["pause", "stop"], paused: ["resume", "stop"], done: [], stopped: [],
  };
  if (name === "remove") {
    if (!world.cards.some((x) => x.id === cardId && x.batch?.id === batchId && x.batch.state === "queued")) return { status: 409, write: null };
  } else if (!allowedByState[batch.state].includes(name)) {
    return { status: 409, write: null };
  }
  if (name === "start" && !world.cards.some((c) => c.batch?.id === batchId)) return { status: 409, write: null };
  return {
    status: 202,
    write: (w) => {
      const b = w.batches.find((x) => x.id === batchId)!;
      if (name === "remove") {
        const c = card(w, cardId!);
        unqueue(c);
        addActivity(w, c.id, `#${c.number} removed from ${b.name}`);
        return;
      }
      if (name === "start") { b.state = "running"; b.startedAt = w.now; }
      if (name === "pause") b.state = "paused";
      if (name === "resume") b.state = "running";
      if (name === "stop") {
        b.state = "stopped";
        b.finishedAt = w.now;
        for (const c of w.cards) if (c.batch?.id === batchId && c.batch.state === "queued") unqueue(c);
      }
      rewaitQueued(w, b);
      addActivity(w, null, `${b.name}: ${name} by you`);
    },
  };
}
