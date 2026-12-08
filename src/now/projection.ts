// Project stored facts onto the Now contract. Shared by the database and test fixtures.

import { LINK_OPTIONS, NEED_OPTIONS } from "../engine/policy.ts";
import { compareBatches } from "./apply.ts";
import {
  LANE_ORDER, OPEN_RUN_STATES,
  type ActivityItem, type Batch, type BatchCommandView, type Card, type CardAction, type Finding, type Hold, type Id,
  type Lane, type LaneMeta, type LiveStatus, type Ms, type Need, type NeedKind, type NeedOption, type NowSnapshot,
  type Op, type PolicyView, type Project, type RunKind, type RunState, type RunView, type Server, type Severity,
  type SlotRole, type Stage, type WaitReason, type Waiting, type WaitingOn,
} from "./contract.ts";

const MINUTE = 60_000;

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
  reviewPublications?: RunView["reviewPublications"];
  triage?: RunView["triage"];
  tokensIn: number | null;
  tokensOut: number | null;
  cost: number | null;
  findings: Finding[];
  runtime?: string;
  agentUrl?: string | null;
}

export type Membership = "queued" | "active" | "finished" | "removed";

export interface WCard {
  id: Id;
  projectId: Id;
  number: number | string;
  url?: string;
  title: string;
  size: "S" | "M" | "L" | null;
  risk: "low" | "medium" | "high" | null;
  externalUrl: string | null;
  stage: Stage;
  hold: Hold;
  holdReason: string | null;
  mergeOwner?: PolicyView["merge"];
  awaitingMergeAck?: boolean;
  canReleaseHold?: boolean;
  reason: WaitReason;
  waitingOn?: WaitingOn;
  stageSince?: Ms;
  intervals?: Card["detail"]["intervals"];
  maxFixRounds?: number;
  since: Ms;                  // the open interval's enteredAt
  past: [Stage, WaitingOn, Ms][];   // closed intervals, oldest first; each ends where the next begins
  waitDeadlineAt?: Ms;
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
  triage?: Need["triage"];
  pullRequest?: Need["pullRequest"];
  options?: readonly string[];
  optionLabels?: Readonly<Record<string, string>>;
  newPrUrl?: string | null;
}

export interface WBatch {
  id: Id;
  projectId: Id;
  name: string;
  state: Batch["state"];
  parallelLimit: number;
  startedAt: Ms | null;
  finishedAt: Ms | null;
  members?: { cardId: Id; state: Membership }[];
}

export interface WServer {
  id: Id;
  name: string;
  enabled: boolean;
  state: Server["state"];
  slots: { id: Id; role: SlotRole; slotNo: number }[];
}

export interface NowFacts {
  boot: string;
  seq: number;
  now: Ms;
  timezone: string;
  dayStart: Ms;
  policy: PolicyView;
  runtimes: LiveStatus["runtimes"];
  projects: Project[];
  batches: WBatch[];
  cards: WCard[];
  needs: WNeed[];
  servers: WServer[];
  activity: ActivityItem[];
}

const WAITING_ON: Record<WaitReason, WaitingOn> = {
  owner_decision: "owner", held: "owner",
  gate_pending: "gate", merge_pending: "merge", merge_train: "merge",
  fix_publication: "merge", work_publication: "merge", pr_unobserved: "merge",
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
    case "work_publication": return "Waiting to verify the reported pull request and commit.";
    case "fix_publication": return "Waiting for the pull request to show the reported fix commit.";
    case "gate_pending": return "Waiting for the full gate on the current candidate.";
    case "merge_pending": return "Waiting for GitHub to confirm the gated merge.";
    case "merge_train": return "Waiting for the card at the front of the merge train.";
    case "pr_unobserved": return "Waiting to confirm the pull request head before review.";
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

export function needOptionIds(kind: NeedKind): readonly string[] {
  return NEED_OPTIONS[kind];
}

function optionLabel(kind: NeedKind, id: string): string {
  switch (id) {
    case "dismiss": return "Dismiss";
    case "check_batch": return "Check the batch again";
    case "start_batch": return "Start batch";
    case "resume_batch": return "Resume batch";
    case "stop_batch": return "Stop batch";
    case "release_hold": return "Release hold";
    case "add_to_new_batch": return "Add to a new draft batch";
    case "view_issue": return "Open issue on GitHub";
    case "view_dependency": return "Open dependency on GitHub";
    case "view_pull_request": return "Open pull request on GitHub";
    case "view_batches": return "View batches";
    case "retry_delivery": return "Retry delivery";
    case "retry_alert_possible_duplicate": return "Retry alert (may send twice)";
    case "check_delivery": return "Check delivery again";
    case "confirm_delivery": return "I confirmed it was delivered";
    case "skip_delivery": return "Stop checking delivery";
    case "acknowledge": return "Acknowledge";
    case "label_applied": return "The label change applied";
    case "label_not_applied": return "The label change did not apply";
    case "merge_on_github": return "Merge on GitHub";
    case "send_back": return "Send back to the worker";
    case "wait_longer": return "Wait 30 min more";
    case "cancel_retry": return "Cancel and retry";
    case "cancel_hold": return "Cancel and hold";
    case "look_again": return "Look again";
    case "confirm_missing": return "It did not start: start again";
    case "hold": return kind === "fix_not_published" ? "Hold" : "Hold the card";
    case "treat_as_gone": return "Release after you confirm the worker stopped";
    case "retry": return "Retry";
    case "retry_gate": return "Retry the full gate";
    case "check_merge": return "Check GitHub again";
    case "check_train": return "Check the train again";
    case "check_publication": return "I published it, check again";
    case "rerun_fix": return "Run the fix again";
    case "rerun_work": return "Run the work again";
    case "review_current_head": return "Review the current head";
    case "retry_review": return "Try review again";
    case "drop": return "Drop the card";
    case "one_more": return kind === "fix_rounds_used" ? "Allow one more fix round" : "Allow one more attempt";
    case "continue_new_pr": return "Continue with a new pull request";
    case "remove_dependency": return "Remove the dependency";
    case "change_settings": return "Change settings";
    case "open_pr_on_github": return "Open a pull request on GitHub";
    case "wait_for_pr": return "Wait for the pull request";
    default: return id;
  }
}

function isOpen(run: WRun): boolean {
  return OPEN_RUN_STATES.includes(run.state);
}

const ROLE_ORDER: SlotRole[] = ["worker", "reviewer", "gate"];
const UNFINISHED_BATCH = new Set<Batch["state"]>(["draft", "running", "paused"]);

/**
 * The snapshot without per-viewer fields (section 3.2, rule 7): every `enabled` is false and every
 * `disabledText` null until personalize* fills them in for one session's role.
 */
export function assembleNeutral(world: NowFacts): NowSnapshot {
  const viewerMayAct = false;
  const deniedText = null;
  const projects = new Map(world.projects.map((p) => [p.id, p]));
  const hosts = new Map(world.servers.map((s) => [s.id, s]));
  const allCards = new Map(world.cards.map((c) => [c.id, c]));
  const allBatches = new Map(world.batches.map((b) => [b.id, b]));
  const project = (id: Id) => projects.get(id)!;
  const server = (id: Id) => hosts.get(id)!;
  const cardById = (id: Id) => allCards.get(id)!;
  const batchById = (id: Id) => allBatches.get(id)!;
  const keyOf = (card: WCard) => `#${card.number}`;
  const issueUrl = (card: WCard) => card.url ?? `${project(card.projectId).url}/issues/${card.number}`;

  const openNeeds = world.needs.slice().sort((a, b) => a.openedAt - b.openedAt || a.id - b.id);
  const needIdsOfCard = (id: Id) => openNeeds.filter((n) => n.cardId === id).map((n) => n.id).sort((a, b) => a - b);
  const needIdsOfBatch = (id: Id) => openNeeds.filter((n) => n.batchId === id).map((n) => n.id).sort((a, b) => a - b);

  const inUnfinishedBatch = (card: WCard) =>
    card.batch !== null && (card.batch.state === "queued" || card.batch.state === "active")
    && UNFINISHED_BATCH.has(batchById(card.batch.id).state);
  const dependencyDone = (card: WCard) => card.stage === "done" && !card.awaitingMergeAck;
  const isReady = (card: WCard) =>
    card.stage === "up_next" && card.hold === "none" && card.deps.every((d) => dependencyDone(cardById(d)));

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

  const ordered = (value: number) => (BigInt(value) - BigInt(Number.MIN_SAFE_INTEGER)).toString().padStart(17, "0");

  function stageSince(card: WCard): Ms {
    if (card.stageSince !== undefined) return card.stageSince;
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
        ? `0.${ordered(card.batch!.position)}.${card.orderKey}.${ordered(card.id)}`
        : `1.${card.orderKey}.${ordered(card.id)}`;
    }
    if (lane === "done_today") return `${ordered(-card.closedAt!)}.${ordered(card.id)}`;
    return `${ordered(stageSince(card))}.${ordered(card.id)}`;
  }

  function runView(run: WRun): RunView {
    return {
      id: run.id, kind: run.kind, attempt: run.attempt, state: run.state,
      server: run.server === null ? null : { id: run.server, name: server(run.server).name },
      runtime: run.runtime ?? "T3 Code", model: run.model, effort: run.effort,
      startedAt: run.startedAt, endedAt: run.endedAt, deadlineAt: run.deadlineAt, lastActiveAt: null,
      nudges: run.nudges, cancelRequestedAt: run.cancelRequestedAt, errorClass: run.errorClass,
      agentUrl: run.agentUrl ?? null,
      verdict: run.verdict, reviewedSha: run.reviewedSha,
      ...(run.triage && { triage: run.triage }),
      ...(run.reviewPublications && { reviewPublications: run.reviewPublications }),
      tokensIn: run.tokensIn, tokensOut: run.tokensOut, cost: run.cost, typicalMs: null,
    };
  }

  function waitingOf(card: WCard, run: WRun | null): Waiting {
    return {
      on: card.waitingOn ?? WAITING_ON[card.reason], reason: card.reason, since: card.since,
      text: card.waitText ?? defaultWaitText(card, run),
      ...(card.waitDeadlineAt === undefined ? {} : { deadlineAt: card.waitDeadlineAt }),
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
    const run = latest === null ? null : runView(latest);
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
    if (card.canReleaseHold) {
      actions.push({ kind: "release_hold", label: "Release hold", href: null, enabled: viewerMayAct, disabledText: deniedText });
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
        maxFix: (card.maxFixRounds ?? world.policy.maxFixRounds) + card.grantedFix,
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
        runs: card.runs.slice().reverse().map((r) => ({ ...runView(r), findings: r.findings })),
        intervals: card.intervals ?? intervalStarts.map(([stage, on, enteredAt], i) => ({
          stage, waitingOn: on, enteredAt,
          leftAt: i + 1 < intervalStarts.length ? intervalStarts[i + 1][2] : null, typicalMs: null,
        })),
        dependencies: card.deps.map((d) => {
          const dep = cardById(d);
          return { cardId: dep.id, key: keyOf(dep), title: dep.title, url: issueUrl(dep), stage: dep.stage,
            done: dependencyDone(dep) };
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
    const members = b.members ?? world.cards.flatMap((c) => c.batch?.id === b.id ? [{ cardId: c.id, state: c.batch.state }] : []);
    const count = (state: Membership) => members.filter((m) => m.state === state).length;
    const finished = members.filter((m) => m.state === "finished");
    const commandsFor: Record<Batch["state"], BatchCommandView["command"][]> = {
      draft: ["start"], running: ["pause", "stop"], paused: ["resume", "stop"], done: [], stopped: [],
    };
    const commands: BatchCommandView[] = commandsFor[b.state].map((command) => {
      if (command === "start" && count("queued") + count("active") === 0) {
        return { command, enabled: false, disabledText: deniedText };
      }
      return { command, enabled: viewerMayAct, disabledText: deniedText };
    });
    return {
      id: b.id, projectId: b.projectId, name: b.name, state: b.state, parallelLimit: b.parallelLimit,
      startedAt: b.startedAt, finishedAt: b.finishedAt,
      counts: {
        cards: members.length, queued: count("queued"), active: count("active"), finished: finished.length,
        removed: count("removed"), merged: finished.filter((m) => cardById(m.cardId).stage === "done").length,
        dropped: finished.filter((m) => cardById(m.cardId).stage === "dropped").length,
      },
      openRuns: openRunsOfBatch(b.id), needIds: needIdsOfBatch(b.id), commands, forecast: null,
    };
  });

  // Needs (section 4.3).
  const needs: Need[] = openNeeds.map((n) => {
    const card = n.cardId === null ? null : cardById(n.cardId);
    const prUrl = card?.pr ? `${project(card.projectId).url}/pull/${card.pr.number}` : null;
    const choices = (n.options ?? NEED_OPTIONS[n.kind])
      .filter((id) => id !== "merge_on_github" || n.pullRequest?.headSha !== null);
    const options: NeedOption[] = choices.map((id, i) => {
      const href = id === "merge_on_github" ? prUrl : id === "change_settings" ? "/settings"
        : id === "open_pr_on_github" ? n.newPrUrl ?? null
        : id === "view_issue" && card ? issueUrl(card)
        : id === "view_dependency" && card ? card.deps.map(cardById).find((dep) => !dependencyDone(dep))?.url ?? null
        : id === "view_pull_request" ? prUrl
        : id === "view_batches" ? "/#batches" : null;
      const link = LINK_OPTIONS.includes(id);
      return {
        id, label: n.optionLabels?.[id] ?? optionLabel(n.kind, id), recommended: i === 0 && n.kind !== "label_delivery_unclear", kind: link ? "link" : "decide", href,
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
      title: card ? `${keyOf(card)} ${card.title}` : n.batchId === null ? "Integration" : batchById(n.batchId).name,
      summary: (n.kind === "attempts_used" || n.kind === "fix_rounds_used") && !n.summary.includes("Release hold")
        ? `${n.summary.replace(/\.$/, "")}. If you choose Hold, use Release hold on the card to resume within the existing limits.`
        : n.summary,
      ...(n.triage && { triage: n.triage }),
      ...(n.pullRequest && { pullRequest: n.pullRequest }),
      options, stuck,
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
  const mergePolicyMismatch = world.cards.some((card) =>
    card.mergeOwner !== undefined && card.mergeOwner !== world.policy.merge && laneOf(card) === "gate_merge");
  const titles: Record<Lane, [string, string]> = {
    up_next: ["Up next", "ready, queued or held"],
    working: ["Working", "agents writing code"],
    review_fix: ["Review & fix", "checked by a second agent"],
    gate_merge: ["Gate & merge", mergePolicyMismatch ? "waiting on the merge pipeline"
      : world.policy.merge === "core" ? "full gate and GitHub merge" : "waiting for you to merge"],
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
    viewer: { role: "viewer", access: "" },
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
  const oldById = new Map(before.map((item) => [item.id, item]));
  const newIds = new Set(after.map((item) => item.id));
  for (const old of before) if (!newIds.has(old.id)) ops.push(drop(old.id));
  for (const item of after) {
    const old = oldById.get(item.id);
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
  if (!same(before.lanes, after.lanes) || ops.some((op) => op.op === "card.drop" ||
      (op.op === "card.put" && !before.cards.some((c) => c.id === op.card.id && c.lane === op.card.lane)))) ops.push({ op: "lanes.put", lanes: after.lanes });
  if (!same(before.status, after.status)) ops.push({ op: "status.put", status: after.status });
  const known = new Set(before.activity.map((a) => a.id));
  for (const item of after.activity.slice().reverse()) if (!known.has(item.id)) ops.push({ op: "activity.add", item });
  return ops;
}

// ---------------------------------------------------------------------------------------------------
// Per-viewer fields (section 3.2, rule 7). Stored objects are neutral; each stream and each snapshot
// fills in `enabled` and `disabledText` for its own session's role when it sends them.

type Role = NowSnapshot["viewer"]["role"];
const DENIED = "Viewers can look but not act.";

function personalizeCard(card: StoredCard, role: Role): Card {
  const may = role !== "viewer";
  return { ...card, detail: { ...card.detail, actions: card.detail.actions.map((a) => ({ ...a, enabled: may, disabledText: may ? null : DENIED })) } };
}

function personalizeNeed(need: StoredNeed, role: Role): Need {
  return { ...need, options: need.options.map((o) => ({ ...o, enabled: role !== "viewer" && (o.kind !== "link" || o.href !== null) })) };
}

function personalizeBatch(batch: StoredBatch, role: Role): Batch {
  const may = role !== "viewer";
  return {
    ...batch,
    commands: batch.commands.map((c) => c.command === "start" && batch.counts.queued + batch.counts.active === 0
      ? { ...c, enabled: false, disabledText: may ? "Add cards to the batch first." : DENIED }
      : { ...c, enabled: may, disabledText: may ? null : DENIED }),
  };
}

export function personalizeOps(ops: readonly StoredNowOp[], role: Role): Op[] {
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


type StoredAction = Omit<CardAction, "enabled" | "disabledText">;
type StoredCard = Omit<Card, "detail"> & { detail: Omit<Card["detail"], "actions"> & { actions: StoredAction[] } };
type StoredNeed = Omit<Need, "options"> & { options: Omit<NeedOption, "enabled">[] };
type StoredBatch = Omit<Batch, "commands"> & { commands: Pick<BatchCommandView, "command">[] };

export type StoredNowOp = Exclude<Op, { op: "card.put" | "need.put" | "batch.put" }>
  | { op: "card.put"; card: StoredCard }
  | { op: "need.put"; need: StoredNeed }
  | { op: "batch.put"; batch: StoredBatch };

export function storeOps(ops: readonly Op[]): StoredNowOp[] {
  return ops.map((op) => {
    switch (op.op) {
      case "card.put": return {
        op: op.op, card: { ...op.card, detail: { ...op.card.detail,
          actions: op.card.detail.actions.map(({ kind, label, href }) => ({ kind, label, href })) } },
      };
      case "need.put": return {
        op: op.op, need: { ...op.need, options: op.need.options.map(({ id, label, recommended, kind, href, needsNote }) =>
          ({ id, label, recommended, kind, href, needsNote })) },
      };
      case "batch.put": return {
        op: op.op, batch: { ...op.batch, commands: op.batch.commands.map(({ command }) => ({ command })) },
      };
      default: return op;
    }
  });
}
