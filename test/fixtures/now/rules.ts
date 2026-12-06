// Checks a snapshot against the sample-data rules of docs/design/now-screen-data.md section 7
// (rules 4 to 7) and the derivations of sections 4 and 5 that a snapshot alone can show.
// Returns a list of problems; an empty list means the snapshot follows the contract.

import { LANE_ORDER, OPEN_RUN_STATES, type Card, type Lane, type NowSnapshot, type Stage } from "../../../src/now/contract.ts";
import { needOptionIds, waitingOnFor } from "./world.ts";

const LANE_OF_STAGE: Record<Stage, Lane> = {
  up_next: "up_next", working: "working", review: "review_fix", fix: "review_fix", gate: "gate_merge",
  merge: "gate_merge", done: "done_today", dropped: "done_today",
};

export function checkSnapshot(s: NowSnapshot): string[] {
  const problems: string[] = [];
  const fail = (message: string) => problems.push(message);
  const cardById = new Map(s.cards.map((c) => [c.id, c]));
  const unfinished = new Set(s.batches.filter((b) => ["draft", "running", "paused"].includes(b.state)).map((b) => b.id));
  const isOpen = (state: string) => (OPEN_RUN_STATES as readonly string[]).includes(state);
  const allSlots = s.servers.flatMap((srv) => srv.slots.map((slot) => ({ srv, slot })));

  // Rule 3: one fixed clock; dayStart matches the time zone (sample data uses UTC).
  if (s.timezone === "UTC" && s.dayStart % 86_400_000 !== 0) fail("dayStart is not a UTC midnight");
  if (s.dayStart > s.serverTime) fail("dayStart is after serverTime");

  // Rule 7: slice 1 only.
  if (s.notices !== null || s.suggestion !== null) fail("notices and suggestion must be null in slice 1");
  if (s.policy.gate !== "off" || s.policy.merge !== "owner") fail("policy must be gate off, merge owner");
  for (const b of s.batches) if (b.forecast !== null) fail(`batch ${b.id}: forecast must be null`);
  for (const srv of s.servers) if (srv.metrics !== null) fail(`server ${srv.name}: metrics must be null`);

  // Cards: display order and lanes.
  for (let i = 1; i < s.cards.length; i += 1) {
    const a = s.cards[i - 1];
    const b = s.cards[i];
    const order = LANE_ORDER.indexOf(a.lane) - LANE_ORDER.indexOf(b.lane);
    if (order > 0 || (order === 0 && a.sortKey >= b.sortKey)) fail(`cards ${a.key} and ${b.key} are out of display order`);
  }
  if (s.lanes.length !== 5 || s.lanes.some((l, i) => l.lane !== LANE_ORDER[i])) fail("lanes must be the five lanes in board order");
  for (const lane of s.lanes) {
    const count = s.cards.filter((c) => c.lane === lane.lane).length;
    if (lane.count !== count) fail(`lane ${lane.lane}: count ${lane.count}, cards ${count}`);
    if ((lane.lane === "up_next") !== (lane.backlog !== null)) fail(`lane ${lane.lane}: backlog only for up_next`);
    if (lane.lane !== "done_today" && lane.medianStartToEndMs !== null) fail(`lane ${lane.lane}: median only for done_today`);
  }

  const needsByCard = new Map<number, number[]>();
  for (const n of s.needs) {
    if ((n.cardId === null) === (n.batchId === null)) fail(`need ${n.id}: exactly one of cardId and batchId`);
    if (n.cardId !== null) {
      if (!cardById.has(n.cardId)) fail(`need ${n.id}: card ${n.cardId} is not in the snapshot`);
      needsByCard.set(n.cardId, [...(needsByCard.get(n.cardId) ?? []), n.id]);
    }
    if (n.batchId !== null && !s.batches.some((b) => b.id === n.batchId)) fail(`need ${n.id}: batch ${n.batchId} missing`);
    const ids = n.options.map((o) => o.id);
    if (JSON.stringify(ids) !== JSON.stringify(needOptionIds(n.kind))) fail(`need ${n.id}: options ${ids.join(",")} do not match ${n.kind}`);
    n.options.forEach((o, i) => {
      if (o.recommended !== (i === 0)) fail(`need ${n.id}: only the first option is recommended`);
      if ((o.kind === "link") !== (o.href !== null)) fail(`need ${n.id}: option ${o.id} link and href disagree`);
      if (s.viewer.role === "viewer" && o.enabled) fail(`need ${n.id}: option ${o.id} enabled for a viewer`);
    });
    if ((n.kind === "batch_stuck") !== (n.stuck !== null)) fail(`need ${n.id}: stuck only for batch_stuck`);
  }
  for (let i = 1; i < s.needs.length; i += 1) {
    if (s.needs[i - 1].openedAt > s.needs[i].openedAt) fail("needs are not oldest first");
  }

  for (const c of s.cards) {
    const where = `card ${c.key}`;
    if (!s.projects.some((p) => p.id === c.projectId)) fail(`${where}: project ${c.projectId} missing`);
    if (LANE_OF_STAGE[c.stage] !== c.lane) fail(`${where}: stage ${c.stage} in lane ${c.lane}`);
    if (c.lane === "done_today" && (c.doneAt === null || c.doneAt < s.dayStart)) fail(`${where}: done before today`);
    if (c.lane === "up_next" && !(c.batch !== null || c.ready || c.hold !== "none")) fail(`${where}: not queued, ready or held`);
    if (c.stage === "gate" || c.run?.kind === "gate") fail(`${where}: no gate in slice 1`);

    // Engine rules (rule 5).
    const needIds = (needsByCard.get(c.id) ?? []).slice().sort((a, b) => a - b);
    if (JSON.stringify(needIds) !== JSON.stringify(c.needIds)) fail(`${where}: needIds disagree with the entries`);
    if ((c.hold === "owner") !== (c.needIds.length > 0)) fail(`${where}: hold owner exactly when an entry is open`);
    const kinds = s.needs.filter((n) => n.cardId === c.id).map((n) => n.kind);
    if (new Set(kinds).size !== kinds.length) fail(`${where}: two open entries of one kind`);
    if (c.rounds.fix > c.rounds.maxFix) fail(`${where}: more fix rounds than allowed`);
    if (kinds.includes("fix_rounds_used") && c.rounds.fix !== c.rounds.maxFix) fail(`${where}: fix_rounds_used before the limit`);
    if (c.rounds.maxFix < s.policy.maxFixRounds) fail(`${where}: maxFix below policy`);

    // Waiting (section 4.4) and tone (section 5).
    if (waitingOnFor(c.waiting.reason) !== c.waiting.on) fail(`${where}: waiting on ${c.waiting.on} for ${c.waiting.reason}`);
    if (c.waiting.on === "gate" || c.waiting.on === "merge") fail(`${where}: waiting on gate or merge in slice 1`);
    if ((c.waiting.reason === "none") !== (c.stage === "done" || c.stage === "dropped")) fail(`${where}: reason none only when finished`);
    if (c.needIds.length > 0 && c.waiting.reason !== "owner_decision") fail(`${where}: an open entry shows as owner_decision`);
    const runs = c.detail.runs;
    const open = runs.filter((r) => isOpen(r.state));
    if (open.length > 1) fail(`${where}: more than one open run`);
    const openRun = open[0] ?? null;
    const tone = c.needIds.length > 0 ? "bad"
      : openRun && (openRun.state === "unknown" || openRun.cancelRequestedAt !== null || openRun.nudges > 0) ? "warn" : "normal";
    if (c.tone !== tone) fail(`${where}: tone ${c.tone}, expected ${tone}`);
    if (c.needIds.length === 0 && c.hold === "none" && openRun) {
      const expected = openRun.cancelRequestedAt !== null ? "cancel_pending" : openRun.state === "unknown" ? "run_unclear"
        : openRun.state === "running" ? "agent_working" : "run_starting";
      if (c.waiting.reason !== expected) fail(`${where}: reason ${c.waiting.reason} with an open ${openRun.state} run`);
    }

    // Runs (rule 4).
    const latest = openRun ?? runs.reduce<(typeof runs)[number] | null>((t, r) => (t === null || r.id > t.id ? r : t), null);
    const latestView = latest === null ? null : { ...latest, findings: undefined };
    if (JSON.stringify(c.run) !== JSON.stringify(latestView)) {
      fail(`${where}: run is not the open run or the latest run`);
    }
    for (let i = 1; i < runs.length; i += 1) if (runs[i - 1].id < runs[i].id) fail(`${where}: detail.runs not newest first`);
    if (c.rounds.review !== runs.filter((r) => r.kind === "review").length) fail(`${where}: review rounds miscounted`);
    if (c.rounds.fix !== runs.filter((r) => r.kind === "fix").length) fail(`${where}: fix rounds miscounted`);
    const openFindings: Record<string, number> = {};
    for (const r of runs) for (const f of r.findings) if (f.fixedByRunId === null) openFindings[f.severity] = (openFindings[f.severity] ?? 0) + 1;
    if (JSON.stringify(Object.entries(openFindings).sort()) !== JSON.stringify(Object.entries(c.openFindings).sort())) {
      fail(`${where}: openFindings miscounted`);
    }
    for (const r of runs) {
      const runWhere = `${where} run ${r.id}`;
      if (isOpen(r.state)) {
        if (r.deadlineAt === null) fail(`${runWhere}: open run without deadline`);
        if (r.endedAt !== null) fail(`${runWhere}: open run with endedAt`);
        if (["work", "review", "fix"].includes(r.kind)) {
          const held = allSlots.filter(({ slot }) => slot.run?.runId === r.id);
          if (held.length !== 1) fail(`${runWhere}: holds ${held.length} slots`);
          for (const { srv, slot } of held) {
            if (slot.run!.cardId !== c.id || slot.run!.kind !== r.kind || slot.run!.state !== r.state) fail(`${runWhere}: slot disagrees`);
            if (r.server?.id !== srv.id) fail(`${runWhere}: slot on another server`);
            const role = r.kind === "review" ? "reviewer" : "worker";
            if (slot.role !== role) fail(`${runWhere}: holds a ${slot.role} slot`);
          }
        }
      } else {
        if (r.endedAt === null) fail(`${runWhere}: closed run without endedAt`);
        if (r.startedAt !== null && r.endedAt !== null && r.endedAt < r.startedAt) fail(`${runWhere}: ends before it starts`);
        if (r.deadlineAt !== null) fail(`${runWhere}: closed run with a deadline`);
      }
      if (r.server && !s.servers.some((srv) => srv.id === r.server!.id && srv.name === r.server!.name)) fail(`${runWhere}: unknown server`);
      if (r.kind === "review" && r.server) {
        const prior = runs.filter((p) => p.id < r.id && (p.kind === "work" || p.kind === "fix"))
          .reduce<(typeof runs)[number] | null>((t, p) => (t === null || p.id > t.id ? p : t), null);
        if (prior?.server && prior.server.id === r.server.id) fail(`${runWhere}: review on the worker's server`);
      }
      for (const f of r.findings) {
        if (f.fixedByRunId !== null && !runs.some((p) => p.id === f.fixedByRunId && p.kind === "fix")) fail(`${runWhere}: finding fixed by unknown run`);
      }
      if (r.typicalMs !== null || r.lastActiveAt !== null) fail(`${runWhere}: slice 2/3 field set`);
    }

    // Intervals (data model rule 13: exactly one open interval, matching waiting).
    const intervals = c.detail.intervals;
    const openIntervals = intervals.filter((i) => i.leftAt === null);
    if (openIntervals.length !== 1 || intervals[intervals.length - 1].leftAt !== null) fail(`${where}: one open interval, last`);
    const last = intervals[intervals.length - 1];
    if (last && (last.waitingOn !== c.waiting.on || last.enteredAt !== c.waiting.since || last.stage !== c.stage)) {
      fail(`${where}: open interval disagrees with waiting`);
    }
    for (const i of intervals) if (i.leftAt !== null && i.leftAt < i.enteredAt) fail(`${where}: interval ends before it starts`);
    if (c.stageSince > c.waiting.since) fail(`${where}: stageSince after waiting.since`);

    // Batch membership (rule 4: at most one unfinished batch).
    if (c.batch !== null && !unfinished.has(c.batch.id)) fail(`${where}: batch ${c.batch.id} is not an unfinished batch in the snapshot`);
    if (c.outcome !== (c.stage === "done" ? "merged" : c.stage === "dropped" ? "dropped" : null)) fail(`${where}: outcome`);
    for (const a of c.detail.actions) {
      if (s.viewer.role === "viewer" && a.enabled) fail(`${where}: action ${a.kind} enabled for a viewer`);
    }
    if (c.detail.similar !== null || c.detail.next.some((n) => n.typicalMs !== null)) fail(`${where}: slice 3 field set`);
  }

  // Batches.
  for (const b of s.batches) {
    const where = `batch ${b.name}`;
    const shown = s.cards.filter((c) => c.batch?.id === b.id);
    const openRuns = shown.filter((c) => c.detail.runs.some((r) => isOpen(r.state))).length;
    if (b.openRuns < openRuns) fail(`${where}: openRuns ${b.openRuns} below the open runs shown (${openRuns})`);
    if (b.openRuns > b.parallelLimit) fail(`${where}: openRuns above parallelLimit`);
    const k = b.counts;
    if (k.cards !== k.queued + k.active + k.finished + k.removed) fail(`${where}: counts do not add up`);
    if (k.finished !== k.merged + k.dropped) fail(`${where}: finished is not merged + dropped`);
    if (b.state === "done" && k.queued + k.active > 0) fail(`${where}: done with unfinished cards`);
    if (b.state !== "draft" && b.startedAt === null) fail(`${where}: started batch without startedAt`);
    if ((b.state === "done" || b.state === "stopped") !== (b.finishedAt !== null)) fail(`${where}: finishedAt`);
    const needIds = s.needs.filter((n) => n.batchId === b.id).map((n) => n.id).sort((x, y) => x - y);
    if (JSON.stringify(needIds) !== JSON.stringify(b.needIds)) fail(`${where}: needIds disagree`);
    const allowed = { draft: ["start"], running: ["pause", "stop"], paused: ["resume", "stop"], done: [], stopped: [] }[b.state];
    if (JSON.stringify(b.commands.map((c) => c.command)) !== JSON.stringify(allowed)) fail(`${where}: commands do not fit ${b.state}`);
    for (const c of b.commands) if (s.viewer.role === "viewer" && c.enabled) fail(`${where}: command enabled for a viewer`);
    if (b.state === "draft" && k.cards === 0 && b.commands[0]?.enabled) fail(`${where}: start enabled while empty`);
  }

  // Servers and LiveStatus.
  for (let i = 1; i < s.servers.length; i += 1) if (s.servers[i - 1].name >= s.servers[i].name) fail("servers not ordered by name");
  for (const srv of s.servers) {
    const where = `server ${srv.name}`;
    for (const role of ["worker", "reviewer", "gate"] as const) {
      const free = srv.slots.filter((slot) => slot.role === role && slot.run === null).length;
      if (srv.free[role] !== free) fail(`${where}: free ${role} ${srv.free[role]}, slots say ${free}`);
    }
    const roles = (["worker", "reviewer", "gate"] as const).filter((role) => srv.slots.some((slot) => slot.role === role));
    if (JSON.stringify(roles) !== JSON.stringify(srv.roles)) fail(`${where}: roles disagree with slots`);
    if ((srv.state === "disabled") !== !srv.enabled) fail(`${where}: disabled state and enabled disagree`);
    for (const slot of srv.slots) {
      if (slot.run === null) continue;
      const card = cardById.get(slot.run.cardId);
      const run = card?.detail.runs.find((r) => r.id === slot.run!.runId);
      if (!card || !run || !isOpen(run.state)) fail(`${where}: slot ${slot.id} lists a run that is not open on the board`);
      if (card && card.key !== slot.run.cardKey) fail(`${where}: slot ${slot.id} card key`);
    }
  }
  const enabled = s.servers.filter((srv) => srv.enabled);
  if (s.status.serversEnabled !== enabled.length) fail("status: serversEnabled");
  if (s.status.serversReachable !== enabled.filter((srv) => srv.state === "ok").length) fail("status: serversReachable");
  for (const role of ["worker", "reviewer", "gate"] as const) {
    const slots = enabled.flatMap((srv) => srv.slots.filter((slot) => slot.role === role));
    const want = { busy: slots.filter((slot) => slot.run !== null).length, total: slots.length };
    if (JSON.stringify(want) !== JSON.stringify(s.status.slots[role])) fail(`status: ${role} slots`);
  }

  // Activity.
  if (s.activity.length > 20) fail("activity has more than 20 items");
  for (let i = 1; i < s.activity.length; i += 1) if (s.activity[i - 1].id <= s.activity[i].id) fail("activity not highest id first");
  // Activity cardIds may name cards that left the board (a new day drops done cards but keeps the
  // 20 latest events), so they are not checked here. See docs/design/now-screen-notes.md.

  return problems;
}

/** Cards of one lane in display order: the only grouping the screens do. */
export function cardsOfLane(s: NowSnapshot, lane: Lane): Card[] {
  return s.cards.filter((c) => c.lane === lane);
}
