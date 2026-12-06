// Sample data: a small in-memory "world" of stored facts, and the derivations of section 4 that turn it
// into a NowSnapshot. This plays the part of the server (task 9) for task 10. It is not the engine:
// it derives only what docs/design/now-screen-data.md section 4 lists, from facts written by hand.

import { compareBatches } from "../apply.ts";
import {
  LANE_ORDER, OPEN_RUN_STATES,
  type ActivityItem, type Batch, type BatchCommandView, type Card, type CardAction, type Finding, type Hold, type Id,
  type Lane, type LaneMeta, type LiveStatus, type Ms, type Need, type NeedKind, type NeedOption, type NowSnapshot,
  type Op, type PolicyView, type Project, type RunKind, type RunState, type RunView, type Server, type Severity,
  type SlotRole, type Stage, type StreamMessage, type WaitReason, type Waiting, type WaitingOn,
} from "../contract.ts";

export const MINUTE = 60_000;
export const DAY = 86_400_000;
const RUNTIME = "T3 Code";

export interface WRun {
  id: Id;
  kind: RunKind;
  attempt: number;
  state: RunState;
  server: Id | null;
  slot: Id | null;            // the slot an open work, review or fix run holds
  model: string;
  effort: string;
  startedAt: Ms | null;
  endedAt: Ms | null;
  deadlineAt: Ms | null;
  nudges: number;
  cancelRequestedAt: Ms | null;
  errorClass: string | null;
  verdict: "approve" | "changes" | null;
  reviewedSha: string | null;
  tokensIn: number | null;
  tokensOut: number | null;
  cost: number | null;
  findings: Finding[];
}

export type Membership = "queued" | "active" | "finished" | "removed";

export interface WCard {
  id: Id;
  projectId: Id;
  number: number;
  title: string;
  size: "S" | "M" | "L" | null;
  risk: "low" | "medium" | "high" | null;
  externalUrl: string | null;
  stage: Stage;
  hold: Hold;
  holdReason: string | null;
  reason: WaitReason;
  since: Ms;                  // the open interval's enteredAt
  past: [Stage, WaitingOn, Ms][];   // closed intervals, oldest first; each ends where the next begins
  waitText: string | null;    // null: a default sentence for the reason
  line: string | null;        // null: the waiting text
  happening: string | null;
  nextText: string | null;
  next: { kind: RunKind | "owner"; label: string }[] | null;
  batch: { id: Id; state: Membership; position: number } | null;
  runs: WRun[];               // oldest first
  pr: { number: number; headSha: string } | null;
  closedAt: Ms | null;
  deps: Id[];
  grantedFix: number;         // resolved fix_rounds_used entries with resolution one_more
  orderKey: string;
}

export interface WNeed {
  id: Id;
  kind: NeedKind;
  cardId: Id | null;
  batchId: Id | null;
  openedAt: Ms;
  summary: string;
}

export interface WBatch {
  id: Id;
  projectId: Id;
  name: string;
  state: Batch["state"];
  parallelLimit: number;
  startedAt: Ms | null;
  finishedAt: Ms | null;
}

export interface WServer {
  id: Id;
  name: string;
  enabled: boolean;
  state: Server["state"];
  slots: { id: Id; role: SlotRole; slotNo: number }[];
}

export interface World {
  boot: string;
  seq: number;
  now: Ms;
  timezone: string;
  dayStart: Ms;
  role: NowSnapshot["viewer"]["role"];
  roleRevision: number;
  policy: PolicyView;
  runtimes: LiveStatus["runtimes"];
  projects: Project[];
  batches: WBatch[];
  cards: WCard[];
  needs: WNeed[];
  servers: WServer[];
  activity: ActivityItem[];
}

export const POLICY: PolicyView = {
  gate: "off",
  merge: "owner",
  maxFixRounds: 3,
  maxAttempts: { work: 2, review: 2, fix: 2, gate: 1, merge: 1, triage: 1 },
};

export function utcDayStart(time: Ms): Ms {
  return Math.floor(time / DAY) * DAY;
}

// ---------------------------------------------------------------------------------------------------
// Builders, so scenarios state only what matters.

export function makeRun(id: Id, kind: RunKind, state: RunState, fields: Partial<WRun> = {}): WRun {
  return {
    id, kind, attempt: 1, state, server: null, slot: null, model: "Model A", effort: "high",
    startedAt: null, endedAt: null, deadlineAt: null, nudges: 0, cancelRequestedAt: null, errorClass: null,
    verdict: null, reviewedSha: null, tokensIn: null, tokensOut: null, cost: null, findings: [],
    ...fields,
  };
}

export function makeCard(id: Id, projectId: Id, number: number, title: string, fields: Partial<WCard>): WCard {
  return {
    id, projectId, number, title, size: "M", risk: "low", externalUrl: null, stage: "up_next", hold: "none",
    holdReason: null, reason: "none", since: 0, past: [], waitText: null, line: null, happening: null,
    nextText: null, next: null, batch: null, runs: [], pr: null, closedAt: null, deps: [], grantedFix: 0,
    orderKey: String(number), ...fields,
  };
}

// ---------------------------------------------------------------------------------------------------
// Derivations (section 4).

const WAITING_ON: Record<WaitReason, WaitingOn> = {
  owner_decision: "owner", held: "owner",
  cancel_pending: "agent", run_unclear: "agent", run_starting: "agent", agent_working: "agent",
  dependency_open: "dependency",
  not_in_batch: "slot", batch_draft: "slot", batch_paused: "slot", batch_limit: "slot",
  no_free_slot: "slot", reviewer_server_excluded: "slot", fix_server_busy: "slot",
  none: "nothing",
};

export function waitingOnFor(reason: WaitReason): WaitingOn {
  return WAITING_ON[reason];
}

function defaultWaitText(card: WCard, run: WRun | null): string {
  switch (card.reason) {
    case "agent_working":
      return run?.kind === "review" ? "A second agent is reviewing the pull request."
        : run?.kind === "fix" ? "The agent is fixing the review findings."
          : "The agent is writing code.";
    case "run_starting": return "The agent is starting.";
    case "run_unclear": return "A start was sent and the answer is unclear. The app is checking.";
    case "cancel_pending": return "A cancel was sent and is not confirmed yet.";
    case "not_in_batch": return "Ready, but not in a batch.";
    case "batch_draft": return "Its batch is a draft and has not started.";
    case "batch_paused": return "Its batch is paused.";
    case "batch_limit": return "Its batch already runs as many agents as it allows.";
    case "no_free_slot": return "Every slot of the right kind is busy.";
    case "reviewer_server_excluded": return "The only free reviewer slot is on the worker's own server.";
    case "fix_server_busy": return "The fix waits for its agent's server, which is busy.";
    case "dependency_open": return "Waits for a card it builds on.";
    case "owner_decision": return "Waits for your decision.";
    case "held": return card.holdReason ? `Held: ${card.holdReason}` : "Held by you.";
    case "none": return card.stage === "dropped" ? "Dropped." : "Merged.";
  }
}

const DEFAULT_NEXT: Record<Stage, { kind: RunKind | "owner"; label: string }[]> = {
  up_next: [{ kind: "work", label: "Work" }, { kind: "review", label: "Review" }, { kind: "owner", label: "Merge" }],
  working: [{ kind: "review", label: "Review" }, { kind: "owner", label: "Merge" }],
  review: [{ kind: "owner", label: "Merge" }],
  fix: [{ kind: "review", label: "Review" }, { kind: "owner", label: "Merge" }],
  gate: [],
  merge: [{ kind: "owner", label: "Merge" }],
  done: [],
  dropped: [],
};

const DEFAULT_NEXT_TEXT: Record<Stage, string> = {
  up_next: "Work, then a review by a second agent, then you merge.",
  working: "A second agent reviews the pull request, then you merge.",
  review: "If the review approves, you merge. Findings go back to the worker as a fix round.",
  fix: "Another review after the fix, then you merge.",
  gate: "",
  merge: "You merge on GitHub. The card closes when the merge is seen.",
  done: "Nothing. The card is finished.",
  dropped: "Nothing. The card was dropped.",
};

const NEED_OPTIONS: Record<NeedKind, string[]> = {
  ready_to_merge: ["merge_on_github", "send_back"],
  run_overdue: ["wait_longer", "cancel_retry", "cancel_hold"],
  start_unclear: ["look_again", "confirm_missing", "hold"],
  cancel_unclear: ["look_again", "treat_as_gone"],
  run_failed: ["retry", "hold", "drop"],
  attempts_used: ["one_more", "hold", "drop"],
  fix_rounds_used: ["one_more", "hold", "drop"],
  pr_closed: ["drop", "continue_new_pr"],
  blocked: ["remove_dependency", "drop"],
  cannot_place: ["change_settings", "hold"],
  batch_stuck: [],
};

export function needOptionIds(kind: NeedKind): readonly string[] {
  return NEED_OPTIONS[kind];
}

function optionLabel(kind: NeedKind, id: string): string {
  switch (id) {
    case "merge_on_github": return "Merge on GitHub";
    case "send_back": return "Send back to the worker";
    case "wait_longer": return "Wait 30 min more";
    case "cancel_retry": return "Cancel and retry";
    case "cancel_hold": return "Cancel and hold";
    case "look_again": return "Look again";
    case "confirm_missing": return "It did not start: start again";
    case "hold": return "Hold the card";
    case "treat_as_gone": return "Treat the run as gone";
    case "retry": return "Retry";
    case "drop": return "Drop the card";
    case "one_more": return kind === "fix_rounds_used" ? "Allow one more fix round" : "Allow one more attempt";
    case "continue_new_pr": return "Continue with a new pull request";
    case "remove_dependency": return "Remove the dependency";
    case "change_settings": return "Change settings";
    default: return id;
  }
}

function isOpen(run: WRun): boolean {
  return OPEN_RUN_STATES.includes(run.state);
}

const ROLE_ORDER: SlotRole[] = ["worker", "reviewer", "gate"];
const UNFINISHED_BATCH = new Set<Batch["state"]>(["draft", "running", "paused"]);

/** The snapshot for the world's own role: the neutral snapshot with the per-viewer fields filled in. */
export function assemble(world: World): NowSnapshot {
  return personalizeSnapshot(assembleNeutral(world), world.role);
}

/**
 * The snapshot without per-viewer fields (section 3.2, rule 7): every `enabled` is false and every
 * `disabledText` null until personalize* fills them in for one session's role.
 */
export function assembleNeutral(world: World): NowSnapshot {
  const viewerMayAct = false;
  const deniedText = null;
  const project = (id: Id) => world.projects.find((p) => p.id === id)!;
  const server = (id: Id) => world.servers.find((s) => s.id === id)!;
  const cardById = (id: Id) => world.cards.find((c) => c.id === id)!;
  const batchById = (id: Id) => world.batches.find((b) => b.id === id)!;
  const keyOf = (card: WCard) => `#${card.number}`;
  const issueUrl = (card: WCard) => `${project(card.projectId).url}/issues/${card.number}`;

  const openNeeds = world.needs.slice().sort((a, b) => a.openedAt - b.openedAt || a.id - b.id);
  const needIdsOfCard = (id: Id) => openNeeds.filter((n) => n.cardId === id).map((n) => n.id).sort((a, b) => a - b);
  const needIdsOfBatch = (id: Id) => openNeeds.filter((n) => n.batchId === id).map((n) => n.id).sort((a, b) => a - b);

  const inUnfinishedBatch = (card: WCard) =>
    card.batch !== null && (card.batch.state === "queued" || card.batch.state === "active")
    && UNFINISHED_BATCH.has(batchById(card.batch.id).state);
  const isReady = (card: WCard) =>
    card.stage === "up_next" && card.hold === "none" && card.deps.every((d) => cardById(d).stage === "done");

  function laneOf(card: WCard): Lane | null {
    switch (card.stage) {
      case "up_next": {
        const queued = card.batch?.state === "queued" && inUnfinishedBatch(card);
        return queued || isReady(card) || card.hold !== "none" ? "up_next" : null;
      }
      case "working": return "working";
      case "review": case "fix": return "review_fix";
      case "gate": case "merge": return "gate_merge";
      case "done": case "dropped":
        return card.closedAt !== null && card.closedAt >= world.dayStart ? "done_today" : null;
    }
  }

  const pad = (value: number, width: number) => String(Math.max(0, Math.trunc(value))).padStart(width, "0");

  function stageSince(card: WCard): Ms {
    let since = card.since;
    for (let i = card.past.length - 1; i >= 0; i -= 1) {
      if (card.past[i][0] !== card.stage) break;
      since = card.past[i][2];
    }
    return since;
  }

  function sortKey(card: WCard, lane: Lane): string {
    if (lane === "up_next") {
      const queued = card.batch?.state === "queued" && inUnfinishedBatch(card);
      return queued
        ? `0.${pad(card.batch!.position, 4)}.${card.orderKey}.${pad(card.id, 9)}`
        : `1.${card.orderKey}.${pad(card.id, 9)}`;
    }
    if (lane === "done_today") return `${pad(9_999_999_999_999 - card.closedAt!, 13)}.${pad(card.id, 9)}`;
    return `${pad(stageSince(card), 13)}.${pad(card.id, 9)}`;
  }

  function runView(card: WCard, run: WRun): RunView {
    return {
      id: run.id, kind: run.kind, attempt: run.attempt, state: run.state,
      server: run.server === null ? null : { id: run.server, name: server(run.server).name },
      runtime: RUNTIME, model: run.model, effort: run.effort,
      startedAt: run.startedAt, endedAt: run.endedAt, deadlineAt: run.deadlineAt, lastActiveAt: null,
      nudges: run.nudges, cancelRequestedAt: run.cancelRequestedAt, errorClass: run.errorClass,
      agentUrl: run.startedAt === null ? null : `/sample/agent/${run.id}`,
      verdict: run.verdict, reviewedSha: run.reviewedSha,
      tokensIn: run.tokensIn, tokensOut: run.tokensOut, cost: run.cost, typicalMs: null,
    };
  }

  function waitingOf(card: WCard, run: WRun | null): Waiting {
    return {
      on: WAITING_ON[card.reason], reason: card.reason, since: card.since,
      text: card.waitText ?? defaultWaitText(card, run),
    };
  }

  const cards: Card[] = [];
  let backlog = 0;
  for (const card of world.cards) {
    const lane = laneOf(card);
    if (lane === null) {
      if (card.stage === "up_next") backlog += 1;
      continue;
    }
    const open = card.runs.find(isOpen) ?? null;
    const latest = open ?? card.runs.reduce<WRun | null>((top, r) => (top === null || r.id > top.id ? r : top), null);
    const run = latest === null ? null : runView(card, latest);
    const needIds = needIdsOfCard(card.id);
    const tone = needIds.length > 0 ? "bad"
      : open !== null && (open.state === "unknown" || open.cancelRequestedAt !== null || open.nudges > 0) ? "warn"
        : "normal";
    const openFindings: Partial<Record<Severity, number>> = {};
    for (const r of card.runs) {
      for (const f of r.findings) {
        if (f.fixedByRunId === null) openFindings[f.severity] = (openFindings[f.severity] ?? 0) + 1;
      }
    }
    const firstWork = card.runs.find((r) => r.kind === "work") ?? null;
    const finished = card.stage === "done" || card.stage === "dropped";
    const proj = project(card.projectId);
    const pr = card.pr === null ? null
      : { number: card.pr.number, url: `${proj.url}/pull/${card.pr.number}`, headSha: card.pr.headSha };
    const waiting = waitingOf(card, open ?? latest);
    const intervalStarts: [Stage, WaitingOn, Ms][] = [...card.past, [card.stage, waiting.on, card.since]];
    const actions: CardAction[] = [
      { kind: "open_issue", label: "Open issue", href: issueUrl(card), enabled: viewerMayAct, disabledText: deniedText },
    ];
    if (pr) actions.push({ kind: "open_pr", label: "Open PR", href: pr.url, enabled: viewerMayAct, disabledText: deniedText });
    if (run?.agentUrl) {
      actions.push({ kind: "open_agent", label: "Open agent thread", href: run.agentUrl, enabled: viewerMayAct,
        disabledText: deniedText });
    }
    if (card.batch?.state === "queued" && inUnfinishedBatch(card)) {
      actions.push({ kind: "remove_from_batch", label: "Remove from batch", href: null, enabled: viewerMayAct,
        disabledText: deniedText });
    }
    cards.push({
      id: card.id, projectId: card.projectId, key: keyOf(card), title: card.title, url: issueUrl(card),
      externalUrl: card.externalUrl, size: card.size, risk: card.risk, lane, stage: card.stage,
      stageSince: stageSince(card), sortKey: sortKey(card, lane), hold: card.hold, holdReason: card.holdReason,
      tone, needIds,
      batch: inUnfinishedBatch(card) ? { id: card.batch!.id, position: card.batch!.position } : null,
      ready: isReady(card), waiting, run,
      rounds: {
        review: card.runs.filter((r) => r.kind === "review").length,
        fix: card.runs.filter((r) => r.kind === "fix").length,
        maxFix: world.policy.maxFixRounds + card.grantedFix,
      },
      openFindings, pr,
      outcome: card.stage === "done" ? "merged" : card.stage === "dropped" ? "dropped" : null,
      doneAt: finished ? card.closedAt : null,
      startToEndMs: finished && firstWork?.startedAt != null && card.closedAt !== null
        ? Math.max(0, card.closedAt - firstWork.startedAt) : null,
      line: card.line ?? waiting.text,
      detail: {
        firstStartedAt: firstWork?.startedAt ?? null,
        happening: card.happening ?? waiting.text,
        next: (card.next ?? DEFAULT_NEXT[card.stage]).map((n) => ({ ...n, typicalMs: null })),
        nextText: card.nextText ?? DEFAULT_NEXT_TEXT[card.stage],
        runs: card.runs.slice().reverse().map((r) => ({ ...runView(card, r), findings: r.findings })),
        intervals: intervalStarts.map(([stage, on, enteredAt], i) => ({
          stage, waitingOn: on, enteredAt,
          leftAt: i + 1 < intervalStarts.length ? intervalStarts[i + 1][2] : null, typicalMs: null,
        })),
        dependencies: card.deps.map((d) => {
          const dep = cardById(d);
          return { cardId: dep.id, key: keyOf(dep), title: dep.title, url: issueUrl(dep), stage: dep.stage,
            done: dep.stage === "done" };
        }),
        actions,
        similar: null,
      },
    });
  }
  const compare = (a: Card, b: Card) =>
    LANE_ORDER.indexOf(a.lane) - LANE_ORDER.indexOf(b.lane) || (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0);
  cards.sort(compare);

  // Batches (section 4.6).
  const openRunsOfBatch = (id: Id) => world.cards
    .filter((c) => c.batch?.id === id && (c.batch.state === "queued" || c.batch.state === "active"))
    .filter((c) => c.runs.some(isOpen)).length;
  const shownBatches = world.batches.filter((b) =>
    UNFINISHED_BATCH.has(b.state) || (b.finishedAt !== null && b.finishedAt >= world.dayStart));
  shownBatches.sort(compareBatches);
  const batches: Batch[] = shownBatches.map((b) => {
    const members = world.cards.filter((c) => c.batch?.id === b.id);
    const count = (state: Membership) => members.filter((c) => c.batch!.state === state).length;
    const finished = members.filter((c) => c.batch!.state === "finished");
    const commandsFor: Record<Batch["state"], BatchCommandView["command"][]> = {
      draft: ["start"], running: ["pause", "stop"], paused: ["resume", "stop"], done: [], stopped: [],
    };
    const commands: BatchCommandView[] = commandsFor[b.state].map((command) => {
      if (command === "start" && members.length === 0) {
        return { command, enabled: false, disabledText: deniedText };
      }
      return { command, enabled: viewerMayAct, disabledText: deniedText };
    });
    return {
      id: b.id, projectId: b.projectId, name: b.name, state: b.state, parallelLimit: b.parallelLimit,
      startedAt: b.startedAt, finishedAt: b.finishedAt,
      counts: {
        cards: members.length, queued: count("queued"), active: count("active"), finished: finished.length,
        removed: count("removed"), merged: finished.filter((c) => c.stage === "done").length,
        dropped: finished.filter((c) => c.stage === "dropped").length,
      },
      openRuns: openRunsOfBatch(b.id), needIds: needIdsOfBatch(b.id), commands, forecast: null,
    };
  });

  // Needs (section 4.3).
  const needs: Need[] = openNeeds.map((n) => {
    const card = n.cardId === null ? null : cardById(n.cardId);
    const prUrl = card?.pr ? `${project(card.projectId).url}/pull/${card.pr.number}` : null;
    const options: NeedOption[] = NEED_OPTIONS[n.kind].map((id, i) => {
      const href = id === "merge_on_github" ? prUrl : id === "change_settings" ? "/settings" : null;
      return {
        id, label: optionLabel(n.kind, id), recommended: i === 0, kind: href === null ? "decide" : "link", href,
        needsNote: id === "send_back", enabled: viewerMayAct,
      };
    });
    const stuck = n.kind !== "batch_stuck" ? null : world.cards
      .filter((c) => c.batch?.id === n.batchId && (c.batch.state === "queued" || c.batch.state === "active"))
      .map((c) => {
        const open = c.runs.find(isOpen) ?? null;
        return { cardId: c.id, key: keyOf(c), waiting: waitingOf(c, open) };
      });
    return {
      id: n.id, kind: n.kind, cardId: n.cardId, batchId: n.batchId, openedAt: n.openedAt,
      title: card ? `${keyOf(card)} ${card.title}` : batchById(n.batchId!).name,
      summary: n.summary, options, stuck,
    };
  });

  // Servers (section 4.5).
  const slotRun = new Map<Id, { runId: Id; cardId: Id; cardKey: string; kind: RunKind; state: RunState }>();
  for (const card of world.cards) {
    for (const run of card.runs) {
      if (run.slot !== null && isOpen(run)) {
        slotRun.set(run.slot, { runId: run.id, cardId: card.id, cardKey: keyOf(card), kind: run.kind, state: run.state });
      }
    }
  }
  const servers: Server[] = world.servers.slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((s) => {
      const slots = s.slots.slice()
        .sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || a.slotNo - b.slotNo)
        .map((slot) => ({ ...slot, run: slotRun.get(slot.id) ?? null }));
      const free = { worker: 0, reviewer: 0, gate: 0 };
      for (const slot of slots) if (slot.run === null) free[slot.role] += 1;
      const busy = slots.filter((slot) => slot.run !== null)
        .map((slot) => `${slot.run!.cardKey} ${({ work: "working", review: "review", fix: "fix round" } as Record<string, string>)[slot.run!.kind] ?? slot.run!.kind}`);
      const freeTotal = free.worker + free.reviewer + free.gate;
      const tail = freeTotal === 0 ? "all slots busy" : `${freeTotal} slot${freeTotal === 1 ? "" : "s"} free`;
      const prefix = s.state === "disabled" ? "Disabled · " : s.state === "unreachable" ? "Unreachable · " : "";
      return {
        id: s.id, name: s.name, enabled: s.enabled, state: s.state,
        roles: ROLE_ORDER.filter((role) => slots.some((slot) => slot.role === role)),
        slots, free, line: prefix + [...busy, tail].join(" · "), metrics: null,
      };
    });

  const enabledServers = servers.filter((s) => s.enabled);
  const status: LiveStatus = {
    runtimes: world.runtimes.map((r) => ({ ...r })),
    serversReachable: enabledServers.filter((s) => s.state === "ok").length,
    serversEnabled: enabledServers.length,
    slots: Object.fromEntries(ROLE_ORDER.map((role) => {
      const all = enabledServers.flatMap((s) => s.slots.filter((slot) => slot.role === role));
      return [role, { busy: all.filter((slot) => slot.run !== null).length, total: all.length }];
    })) as LiveStatus["slots"],
  };

  // Lanes (section 4.1).
  const doneDurations = cards.filter((c) => c.lane === "done_today" && c.stage === "done" && c.startToEndMs !== null)
    .map((c) => c.startToEndMs!).sort((a, b) => a - b);
  const median = doneDurations.length === 0 ? null
    : doneDurations.length % 2 === 1 ? doneDurations[(doneDurations.length - 1) / 2]
      : Math.round((doneDurations[doneDurations.length / 2 - 1] + doneDurations[doneDurations.length / 2]) / 2);
  const titles: Record<Lane, [string, string]> = {
    up_next: ["Up next", "ready, queued or held"],
    working: ["Working", "agents writing code"],
    review_fix: ["Review & fix", "checked by a second agent"],
    gate_merge: ["Gate & merge", "waiting for you to merge"],
    done_today: ["Done today", median === null ? "nothing merged yet today"
      : `median ${Math.round(median / MINUTE)} min start to merge`],
  };
  const lanes: LaneMeta[] = LANE_ORDER.map((lane) => ({
    lane, title: titles[lane][0], subtitle: titles[lane][1], count: cards.filter((c) => c.lane === lane).length,
    backlog: lane === "up_next" ? backlog : null,
    medianStartToEndMs: lane === "done_today" ? median : null,
  }));

  return {
    boot: world.boot, seq: world.seq, serverTime: world.now, timezone: world.timezone, dayStart: world.dayStart,
    viewer: { role: world.role, access: `sample-session.r${world.roleRevision}` },
    policy: { ...world.policy, maxAttempts: { ...world.policy.maxAttempts } },
    status, projects: world.projects.map((p) => ({ ...p })), batches, needs, cards, lanes, servers,
    activity: world.activity.slice().sort((a, b) => b.id - a.id).slice(0, 20),
    notices: null, suggestion: null,
  };
}

// ---------------------------------------------------------------------------------------------------
// Diffing two snapshots into the ops of one change message (rule 2: every changed object).

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function diffList<T extends { id: Id }>(before: T[], after: T[], put: (item: T) => Op, drop: (id: Id) => Op): Op[] {
  const ops: Op[] = [];
  for (const old of before) if (!after.some((item) => item.id === old.id)) ops.push(drop(old.id));
  for (const item of after) {
    const old = before.find((o) => o.id === item.id);
    if (!old || !same(old, item)) ops.push(put(item));
  }
  return ops;
}

export function diffSnapshots(before: NowSnapshot, after: NowSnapshot): Op[] {
  const ops: Op[] = [];
  if (before.dayStart !== after.dayStart) ops.push({ op: "day.put", dayStart: after.dayStart });
  if (!same(before.policy, after.policy)) ops.push({ op: "policy.put", policy: after.policy });
  if (!same(before.projects, after.projects)) ops.push({ op: "projects.put", projects: after.projects });
  ops.push(...diffList(before.batches, after.batches, (batch) => ({ op: "batch.put", batch }), (id) => ({ op: "batch.drop", id })));
  ops.push(...diffList(before.cards, after.cards, (card) => ({ op: "card.put", card }), (id) => ({ op: "card.drop", id })));
  ops.push(...diffList(before.needs, after.needs, (need) => ({ op: "need.put", need }), (id) => ({ op: "need.drop", id })));
  ops.push(...diffList(before.servers, after.servers, (server) => ({ op: "server.put", server }), (id) => ({ op: "server.drop", id })));
  if (!same(before.lanes, after.lanes)) ops.push({ op: "lanes.put", lanes: after.lanes });
  if (!same(before.status, after.status)) ops.push({ op: "status.put", status: after.status });
  const known = new Set(before.activity.map((a) => a.id));
  for (const item of after.activity.slice().reverse()) if (!known.has(item.id)) ops.push({ op: "activity.add", item });
  return ops;
}

// ---------------------------------------------------------------------------------------------------
// A scripted server: holds a world, publishes changes with sequence numbers and keeps a ring buffer.

export function cloneWorld(world: World): World {
  return structuredClone(world);
}

// ---------------------------------------------------------------------------------------------------
// Per-viewer fields (section 3.2, rule 7). Stored objects are neutral; each stream and each snapshot
// fills in `enabled` and `disabledText` for its own session's role when it sends them.

type Role = NowSnapshot["viewer"]["role"];
const DENIED = "Viewers can look but not act.";

function personalizeCard(card: Card, role: Role): Card {
  const may = role !== "viewer";
  return { ...card, detail: { ...card.detail, actions: card.detail.actions.map((a) => ({ ...a, enabled: may, disabledText: may ? null : DENIED })) } };
}

function personalizeNeed(need: Need, role: Role): Need {
  return { ...need, options: need.options.map((o) => ({ ...o, enabled: role !== "viewer" })) };
}

function personalizeBatch(batch: Batch, role: Role): Batch {
  const may = role !== "viewer";
  return {
    ...batch,
    commands: batch.commands.map((c) => c.command === "start" && batch.counts.cards === 0
      ? { ...c, enabled: false, disabledText: may ? "Add cards to the batch first." : DENIED }
      : { ...c, enabled: may, disabledText: may ? null : DENIED }),
  };
}

export function personalizeOps(ops: readonly Op[], role: Role): Op[] {
  return ops.map((op) => {
    switch (op.op) {
      case "card.put": return { ...op, card: personalizeCard(op.card, role) };
      case "need.put": return { ...op, need: personalizeNeed(op.need, role) };
      case "batch.put": return { ...op, batch: personalizeBatch(op.batch, role) };
      default: return op;
    }
  });
}

export function personalizeSnapshot(s: NowSnapshot, role: Role): NowSnapshot {
  return {
    ...s,
    cards: s.cards.map((c) => personalizeCard(c, role)),
    needs: s.needs.map((n) => personalizeNeed(n, role)),
    batches: s.batches.map((b) => personalizeBatch(b, role)),
  };
}

type ChangeMessage = Extract<StreamMessage, { type: "change" }>;

export function personalizeMessage(message: ChangeMessage, role: Role): ChangeMessage {
  return { ...message, ops: personalizeOps(message.ops, role) };
}

/** Next free activity id: the one allocator every scripted write uses. */
export function nextActivityId(world: World): Id {
  return Math.max(0, ...world.activity.map((a) => a.id)) + 1;
}

export function addActivity(world: World, cardId: Id | null, text: string): void {
  world.activity.push({ id: nextActivityId(world), at: world.now, cardId, text });
}

export class ScriptedServer {
  world: World;
  /** Neutral messages: no per-viewer fields (rule 7). */
  readonly ring: ChangeMessage[] = [];
  static readonly RING_SIZE = 500;

  constructor(world: World) {
    this.world = cloneWorld(world);
  }

  snapshot(): NowSnapshot {
    return assemble(this.world);
  }

  /**
   * Apply one write; returns the change message for the world's own role, or null when nothing shown
   * changed (rule 1). The ring keeps the neutral message.
   */
  change(write: (world: World) => void, advanceMs = 5_000): ChangeMessage | null {
    const before = assembleNeutral(this.world);
    const next = cloneWorld(this.world);
    next.now += advanceMs;
    write(next);
    const ops = diffSnapshots(before, assembleNeutral({ ...next, seq: before.seq }));
    this.world = next;
    if (ops.length === 0) return null;
    this.world.seq += 1;
    const message = { type: "change" as const, boot: this.world.boot, seq: this.world.seq, at: this.world.now, ops };
    this.ring.push(message);
    if (this.ring.length > ScriptedServer.RING_SIZE) this.ring.shift();
    return personalizeMessage(message, this.world.role);
  }

  /**
   * Rule 6: the messages after `after`, filled in for `role` (rule 7), or null when the request must
   * get a reload.
   */
  replay(boot: string, after: number, role: Role = this.world.role): ChangeMessage[] | null {
    if (boot !== this.world.boot || after > this.world.seq || after < 0) return null;
    if (after === this.world.seq) return [];
    const oldest = this.ring[0]?.seq ?? Infinity;
    if (after + 1 < oldest) return null;
    return this.ring.filter((m) => m.seq > after).map((m) => personalizeMessage(m, role));
  }
}
