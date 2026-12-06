// The walk of engine.md section 9 (acceptance check 4), shared by test/engine-walk.test.ts and
// test/engine-walk-more.test.ts so the walks run in parallel. Not a test file itself.
//
// Engine acceptance check 4: the walk of engine.md section 9. Two cards, two servers with one worker and one
// reviewer slot each, a batch limit of 1 and of 2. From the start of the batch, every reachable state is visited
// breadth first, and E1 to E6 and E11 to E17 (plus E7 via the pass check) are checked in each.
//
// State-space quotient:
// - Deadlines are classified as current (before deadline_at), expired (clock advances to deadline_at and the pass
//   applies DeadlinePassed; repeated unknown/running/cancel timeouts map to the same canonical key and add no new
//   states), and superseded (checked on every open run in every visited state; must produce zero changes).
// - Server symmetry (host-a <-> host-b, identical worker+reviewer slots) and card symmetry (c1 <-> c2 when there
//   is no dependency) quotient mirror states without dropping any rule-visible distinction.
// - Pull request closed (at the head, and at a new head in merge), reopened, and replaced after the owner's
//   "continue with a new pull request" are walked moves in a dedicated walk: the states after them are visited
//   like any other. The two-card walks try them as one-step probes (walking them there too multiplies the states
//   by about four and takes about 40 s).
// - Orthogonal environment switches (HostChanged, BatchCommand pause/resume/stop/remove, early RunReported in
//   starting/unknown, and owner retry/extra-round grants) are checked both by dedicated two-card walks
//   (outage/recovery and batch-control) and by transition probes across visited states.

import assert from "node:assert/strict";
import { apply, defaultPolicy, type Fact, type Id, type Policy, type View } from "../../src/engine/index.ts";
import { allowedTries, triesInRound } from "../../src/engine/want.ts";
import { checkDelivery, checkPass, checkState } from "./engine-rules.ts";
import { isOpenState, random, sha, World } from "./engine-world.ts";

const HEADS = [sha(0xa), sha(0xb)];
const GRANTING = new Set(["attempts_used:one_more", "pr_not_observed:rerun_work", "review_head_churn:retry_review", "run_failed:retry", "run_overdue:cancel_retry", "fix_rounds_used:one_more"]);
const LINK = new Set(["merge_on_github", "change_settings"]);
const MAX_STATES = 50_000;

function walkPolicy(maxNudges = 1): Policy {
  return { ...defaultPolicy("walk"), max_fix_rounds: 1, max_attempts: { work: 1, review: 1, fix: 1 }, max_nudges: maxNudges };
}

export interface WalkOptions {
  limit: number;
  dependency?: boolean;
  /** Keep host-b disabled and toggle host-a off/on to walk CannotPlace & HostChanged recovery. */
  hostOutage?: boolean;
  /** Walk batch commands (pause/resume/stop/remove) alongside card progress. */
  batchControl?: boolean;
  /** Start from draft so BatchCommand start and up_next/blocked are walked from the initial state. */
  startDraft?: boolean;
  maxNudges?: number;
  /** Run one-step probes for orthogonal section-3 facts from every visited state. */
  probeOrthogonal?: boolean;
  /** Walk pull request closed, reopened and replaced as moves (enqueue the states after them). */
  prFollowUps?: boolean;
  /** Only card 1 is in the batch (card 2 exists outside it). */
  singleCard?: boolean;
}

function start(opts: WalkOptions): World {
  const w = new World(walkPolicy(opts.maxNudges ?? 1));
  const p = w.addProject();
  w.addHost("host-a", ["worker", "reviewer"]);
  w.addHost("host-b", ["worker", "reviewer"]);
  const c1 = w.addCard(p);
  const c2 = w.addCard(p);
  const b = w.addBatch(p, opts.limit);
  w.addMember(b, c1);
  if (!opts.singleCard) w.addMember(b, c2);
  if (opts.dependency) w.addDependency(c2, c1);
  if (opts.hostOutage) w.setHostEnabled(2, false);
  if (!opts.startDraft) {
    w.deliver({ type: "BatchCommand", batch_id: b, command: "start" });
    w.pass();
  }
  return w;
}

/** Exact rule-visible state key, canonicalized under server symmetry (and card symmetry when independent). */
function key(w: World, dependency: boolean): string {
  const b = w.batches.get(1)!;
  let batchNeeds = "";
  const byCardRuns = new Map<Id, typeof w.runs extends Map<Id, infer R> ? R[] : never>([[1, []], [2, []]]);
  const byCardNeeds = new Map<Id, typeof w.needs extends Map<Id, infer N> ? N[] : never>([[1, []], [2, []]]);
  const byCardMem = new Map<Id, string>([[1, ""], [2, ""]]);

  for (const r of w.runs.values()) byCardRuns.get(r.card_id)!.push(r);
  for (const list of byCardRuns.values()) list.sort((a, b2) => a.id - b2.id);
  for (const n of w.needs.values()) {
    if (n.card_id !== null) byCardNeeds.get(n.card_id)!.push(n);
    else if (n.batch_id !== null && n.resolved_at === null) batchNeeds = batchNeeds ? `${batchNeeds}+${n.kind}` : n.kind;
  }
  for (const m of w.members.values()) byCardMem.set(m.card_id, `${byCardMem.get(m.card_id)}${m.state}`);

  const h1 = w.hosts.get(1)!.enabled ? 1 : 0;
  const h2 = w.hosts.get(2)!.enabled ? 1 : 0;

  const cardKey = (cid: Id, swapHost: boolean): string => {
    const mh = (h: Id | null | undefined): number => (h === null || h === undefined || h === 0 ? 0 : swapHost ? (h === 1 ? 2 : 1) : h);
    const c = w.cards.get(cid)!;
    const runs = byCardRuns.get(cid)!;
    const open = runs.find((r) => isOpenState(r.state));
    const needs = byCardNeeds.get(cid)!;
    const openNeeds = needs.filter((n) => n.resolved_at === null).map((n) => n.kind).sort().join("+");
    const member = byCardMem.get(cid)!;

    if (c.stage === "done" || c.stage === "dropped") {
      if (open === undefined) return `${c.stage}.${member}`;
      return `${c.stage}.${openNeeds}.${member}.${open.kind}/${open.state}/${mh(open.host_id)}`;
    }
    // The open run's base commit against the card's head decides how its report counts (E13, E17).
    const base = open === undefined ? "" : open.base_sha === null ? "n" : open.base_sha === c.head_sha ? "=" : "x";
    const openKey =
      open === undefined
        ? "-"
        : `${open.kind}/${open.state}/${mh(open.host_id)}/${open.cancel_requested_at === null ? 0 : 1}/${open.state === "running" && open.cancel_requested_at === null ? open.nudges : 0}/${base}`;
    const held = needs.some((n) => n.resolved_at !== null && (n.resolution === "hold" || n.resolution === "cancel_hold")) ? 1 : 0;
    const grants = needs.filter((n) => n.resolved_at !== null && GRANTING.has(`${n.kind}:${n.resolution}`) && n.kind !== "fix_rounds_used").length;
    const fixGrants = needs.filter((n) => n.resolved_at !== null && n.kind === "fix_rounds_used" && n.resolution === "one_more").length;
    const head = `${c.pr_number === null ? 0 : 1}${c.head_sha === null ? 0 : 1}${c.task_pull_request === JSON.stringify([c.pr_number, "open", c.head_sha]) ? 1 : 0}${c.publication_run_id == null ? 0 : c.publication_deadline_at == null ? 1 : 2}`;
    const kind = c.stage === "review" ? "review" : c.stage === "fix" ? "fix" : c.stage === "merge" ? "" : "work";
    // Tries and owner grants of the current step, as the engine counts them (E14).
    const view = { runs, needs } as unknown as View;
    const tries = kind === "" ? 0 : triesInRound(runs, kind);
    const late = c.stage === "review" || c.stage === "fix" || c.stage === "merge";
    const fixLeft = late ? Math.max(0, w.policy.max_fix_rounds + fixGrants - runs.filter((r) => r.kind === "fix").length) : 0;
    const triesLeft = kind === "" ? 0 : Math.max(0, allowedTries(view, kind, w.policy) - tries);
    const lastWorker = late ? mh(runs.filter((r) => (r.kind === "work" || r.kind === "fix") && r.host_id !== null).at(-1)?.host_id ?? 0) : 0;
    const parent = late ? runs.filter((r) => r.kind === "work" && r.state === "succeeded").at(-1) : undefined;
    const agent = late && (c.stage !== "fix" || tries === 0) ? `${mh(parent?.host_id)}${parent?.external_ref ? "r" : ""}` : "";
    const waived = (c.stage === "up_next" || c.stage === "working") && dependency && w.deps.some((d) => d.card_id === cid && d.waived === true) ? 1 : 0;
    return `${c.stage}.${c.hold}.${head}.${openNeeds}.${grants}${fixGrants}${held}${waived}.${member}.${triesLeft}.${fixLeft}.${lastWorker}.${agent}.${openKey}`;
  };

  const k1a = cardKey(1, false);
  const k2a = cardKey(2, false);
  const a = !dependency && k2a < k1a ? `${b.state}|${batchNeeds}|${h1}${h2}|${k2a}|${k1a}` : `${b.state}|${batchNeeds}|${h1}${h2}|${k1a}|${k2a}`;
  const k1b = cardKey(1, true);
  const k2b = cardKey(2, true);
  const b2 = !dependency && k2b < k1b ? `${b.state}|${batchNeeds}|${h2}${h1}|${k2b}|${k1b}` : `${b.state}|${batchNeeds}|${h2}${h1}|${k1b}|${k2b}`;
  return a < b2 ? a : b2;
}

const other = (head: string | null): string => (head === HEADS[0] ? HEADS[1]! : HEADS[0]!);

type Move = { fact: Fact } | { host: Id } | { time: Id };

function reportsFor(w: World, run: { id: Id; card_id: Id; kind: string; launch_key: string; base_sha: string | null }): Fact[] {
  const card = w.cards.get(run.card_id)!;
  const { launch_key } = run;
  const report = (result: unknown): Fact => ({ type: "RunReported", card_id: run.card_id, launch_key, result });
  if (run.kind === "work") return [report({ pr_number: 100 + run.card_id, head_sha: other(card.head_sha), summary: "done" })];
  if (run.kind === "review") {
    return [
      report({ verdict: "approve", reviewed_sha: card.head_sha ?? HEADS[0], findings: [] }),
      report({ verdict: "changes", reviewed_sha: card.head_sha ?? HEADS[0], findings: [{ severity: "major", title: "Fix it" }] }),
      report({ verdict: "approve", reviewed_sha: other(card.head_sha), findings: [] }),
    ];
  }
  const open = [...w.findings.values()].filter((f) => f.fixed_by_run_id === null).map((f) => f.id);
  return [
    report({ head_sha: other(run.base_sha), addressed: open }),
    report({ head_sha: run.base_sha ?? HEADS[0], addressed: [] }),
  ];
}

/** Section 3 facts that can advance this state (scheduler facts come from pass()). */
function moves(w: World, opts: WalkOptions): Move[] {
  const out: Move[] = [];
  const batch = w.batches.get(1)!;
  for (const run of w.runs.values()) {
    if (!isOpenState(run.state)) continue;
    const id = run.id;
    const reports = reportsFor(w, run);
    out.push({ time: id });
    switch (run.state) {
      case "reserved":
        out.push({ fact: { type: "StartSending", run_id: id } });
        break;
      case "starting":
        out.push(
          { fact: { type: "StartConfirmed", run_id: id, external_ref: `agent-${id}` } },
          { fact: { type: "StartRefused", run_id: id, error_class: "transient" } },
          { fact: { type: "StartRefused", run_id: id, error_class: "permanent" } },
          { fact: { type: "StartUnclear", run_id: id } },
        );
        break;
      case "unknown":
        out.push(
          { fact: { type: "LookupFound", run_id: id, external_ref: `agent-${id}`, status: "active" } },
          { fact: { type: "LookupFound", run_id: id, external_ref: `agent-${id}`, status: "errored" } },
          { fact: { type: "LookupFound", run_id: id, external_ref: `agent-${id}`, status: "gone" } },
          { fact: { type: "LookupNotFound", run_id: id } },
        );
        break;
      case "running":
        out.push(
          ...reports.map((fact) => ({ fact })),
          { fact: { type: "RunObserved", run_id: id, observation_id: `obs-${w.next.run}-${run.nudges}-idle`, status: "idle" } },
          { fact: { type: "RunObserved", run_id: id, observation_id: `obs-${w.next.run}-errored`, status: "errored" } },
          { fact: { type: "RunObserved", run_id: id, observation_id: `obs-${w.next.run}-gone`, status: "gone" } },
        );
        if (run.cancel_requested_at !== null) out.push({ fact: { type: "CancelConfirmed", run_id: id } });
        break;
    }
  }
  for (const c of w.cards.values()) {
    if (c.stage === "done" || c.stage === "dropped") continue;
    const prNumber = c.pr_number ?? 100 + c.id;
    const head = c.head_sha ?? HEADS[0]!;
    out.push({ fact: { type: "PullRequestObserved", card_id: c.id, number: prNumber, state: "merged", head_sha: head } });
    out.push({ fact: { type: "TaskChanged", card_id: c.id, closed: true } });
    if (c.stage === "review" && c.pr_number !== null && c.task_pull_request !== JSON.stringify([c.pr_number, "open", head])) {
      out.push({ fact: { type: "PullRequestObserved", card_id: c.id, number: prNumber, state: "open", head_sha: head } });
    }
    if (c.publication_run_id != null && c.publication_deadline_at != null) {
      const pending = w.runs.get(c.publication_run_id)!;
      out.push({ fact: { type: "PullRequestObserved", card_id: c.id, number: prNumber, state: "open", head_sha: pending.head_sha! } });
    }
    if (c.stage === "merge" && c.pr_number !== null) {
      out.push({ fact: { type: "PullRequestObserved", card_id: c.id, number: prNumber, state: "open", head_sha: other(c.head_sha) } });
      // Closed at a new head: the approval is void (E17).
      if (opts.prFollowUps) out.push({ fact: { type: "PullRequestObserved", card_id: c.id, number: prNumber, state: "closed", head_sha: other(c.head_sha) } });
    }
    if (!opts.prFollowUps) {
      // Walked only in the dedicated walk; the others probe a close from every state.
    } else if (c.pr_number !== null) {
      out.push({ fact: { type: "PullRequestObserved", card_id: c.id, number: prNumber, state: "closed", head_sha: head } });
      const closed = [...w.needs.values()].some((n) => n.card_id === c.id && n.kind === "pr_closed" && n.resolved_at === null);
      if (closed) out.push({ fact: { type: "PullRequestObserved", card_id: c.id, number: prNumber, state: "open", head_sha: head } });
    } else if (c.head_sha !== null) {
      // The replacement pull request after "continue with a new pull request", from the same branch.
      out.push({ fact: { type: "PullRequestObserved", card_id: c.id, number: 200 + c.id, state: "open", head_sha: c.head_sha } });
    }
    if (opts.batchControl && (batch.state === "running" || batch.state === "paused")) {
      const mem = w.openMembership(c.id);
      const hasOpen = [...w.runs.values()].some((r) => r.card_id === c.id && isOpenState(r.state));
      if (mem !== null && !hasOpen) out.push({ fact: { type: "BatchCommand", batch_id: batch.id, command: "remove", card_id: c.id } });
    }
  }
  for (const n of w.needs.values()) {
    if (n.resolved_at !== null) continue;
    for (const option of n.options) {
      if (LINK.has(option)) continue;
      if (GRANTING.has(`${n.kind}:${option}`)) continue;
      const card = n.card_id === null ? undefined : w.cards.get(n.card_id);
      const pull_request = card && { number: card.pr_number, headSha: card.head_sha };
      out.push({ fact: { type: "OwnerDecision", need_id: n.id, option, pull_request, note: "note", user_id: null } });
    }
  }
  if (opts.startDraft && batch.state === "draft") {
    out.push({ fact: { type: "BatchCommand", batch_id: batch.id, command: "start" } });
  }
  if (opts.batchControl) {
    if (batch.state === "running") {
      out.push({ fact: { type: "BatchCommand", batch_id: batch.id, command: "pause" } });
      out.push({ fact: { type: "BatchCommand", batch_id: batch.id, command: "stop" } });
    } else if (batch.state === "paused") {
      out.push({ fact: { type: "BatchCommand", batch_id: batch.id, command: "resume" } });
      out.push({ fact: { type: "BatchCommand", batch_id: batch.id, command: "stop" } });
    }
  }
  if (opts.hostOutage) out.push({ host: 1 });
  return out;
}

/** Check orthogonal section-3 facts (superseded deadlines, early reports, PR closed, retry grants, batch/host switches). */
function probeState(
  w: World,
  hooks: World["hooks"],
  stages: Set<string>,
  probeOrthogonal: boolean,
): number {
  let probes = 0;
  // Superseded deadlines: direct pure check (no clone needed), must produce zero changes.
  for (const run of w.runs.values()) {
    if (!isOpenState(run.state)) continue;
    const res = apply(w.cardView(run.card_id), { type: "DeadlinePassed", run_id: run.id, deadline_at: run.deadline_at! - 1 }, w.now, w.policy);
    assert.equal(res.changes.length, 0, "superseded deadline changed something");
    assert.equal(res.reason, "superseded");
    probes++;
  }
  if (!probeOrthogonal) return probes;

  const tryFacts = (facts: Fact[]): void => {
    const next = w.clone();
    next.hooks = hooks;
    for (const f of facts) {
      next.deliver(f);
      next.pass();
      checkState(next);
    }
    for (const c of next.cards.values()) stages.add(`${c.stage}/${c.hold}`);
    probes++;
  };

  // Early RunReported on starting / unknown runs proves the run exists.
  for (const run of w.runs.values()) {
    if (run.state === "starting" || run.state === "unknown") {
      tryFacts([reportsFor(w, run)[0]!]);
    }
  }
  // PR closed (walked as a move in the dedicated walk), and granting OwnerDecision (extra attempt / fix round).
  for (const c of w.cards.values()) {
    if (c.stage !== "done" && c.stage !== "dropped" && c.pr_number !== null) {
      tryFacts([{ type: "PullRequestObserved", card_id: c.id, number: c.pr_number, state: "closed", head_sha: c.head_sha ?? HEADS[0]! }]);
    }
  }
  for (const n of w.needs.values()) {
    if (n.resolved_at !== null) continue;
    for (const option of n.options) {
      if (GRANTING.has(`${n.kind}:${option}`)) {
        tryFacts([{ type: "OwnerDecision", need_id: n.id, option, note: "note", user_id: null }]);
      }
    }
  }
  // Batch pause -> resume, stop, and host outage -> recovery.
  const b = w.batches.get(1)!;
  if (b.state === "running") {
    tryFacts([
      { type: "BatchCommand", batch_id: b.id, command: "pause" },
      { type: "BatchCommand", batch_id: b.id, command: "resume" },
    ]);
    tryFacts([{ type: "BatchCommand", batch_id: b.id, command: "stop" }]);
  }
  const hostProbe = w.clone();
  hostProbe.hooks = hooks;
  hostProbe.setHostEnabled(1, false);
  hostProbe.pass();
  checkState(hostProbe);
  hostProbe.setHostEnabled(1, true);
  hostProbe.pass();
  checkState(hostProbe);
  probes++;
  return probes;
}

/** Pull-request follow-ups a visited state shows: reached through walked moves, not one-step probes. */
function followUps(w: World): string[] {
  const out: string[] = [];
  for (const n of w.needs.values()) {
    if (n.kind !== "pr_closed" || n.resolution === null) continue;
    const card = w.cards.get(n.card_id!)!;
    out.push(`pr_closed:${n.resolution}:${card.stage}`);
  }
  return out;
}

export function walk(opts: WalkOptions): { states: number; transitions: number; probes: number; stages: Set<string>; followUps: Set<string> } {
  const dependency = opts.dependency ?? false;
  const rand = random(opts.limit * 7 + (dependency ? 1 : 0) + (opts.hostOutage ? 3 : 0) + (opts.batchControl ? 5 : 0));
  const hooks = {
    afterDeliver: (world: World, d: Parameters<typeof checkDelivery>[1]) => checkDelivery(world, d, rand, false),
    afterPass: (world: World, p: Parameters<typeof checkPass>[1]) => checkPass(world, p, rand, false),
  };
  const first = start(opts);
  first.hooks = hooks;
  checkState(first);
  const seen = new Set<string>([key(first, dependency)]);
  const queue: World[] = [first];
  const stages = new Set<string>();
  const follow = new Set<string>();
  for (const c of first.cards.values()) stages.add(`${c.stage}/${c.hold}`);
  let transitions = 0;
  let probes = 0;

  for (let i = 0; i < queue.length; i++) {
    const w = queue[i]!;
    queue[i] = undefined as unknown as World;
    probes += probeState(w, hooks, stages, opts.probeOrthogonal ?? false);

    for (const move of moves(w, opts)) {
      const next = w.clone();
      next.hooks = hooks;
      let changed = true;
      try {
        if ("fact" in move) {
          changed = next.deliver(move.fact).changes.length > 0;
        } else if ("host" in move) {
          next.setHostEnabled(move.host, !next.hosts.get(move.host)!.enabled);
        } else {
          next.now = Math.max(next.now, next.runs.get(move.time)!.deadline_at!);
        }
        if (changed) {
          next.pass();
          checkState(next);
        }
      } catch (error) {
        throw new Error(`walk (limit ${opts.limit}) from ${key(w, dependency)} with ${JSON.stringify(move)}: ${(error as Error).message}`, {
          cause: error,
        });
      }
      transitions++;
      if (!changed) continue;
      for (const c of next.cards.values()) stages.add(`${c.stage}/${c.hold}`);
      for (const f of followUps(next)) follow.add(f);
      const k = key(next, dependency);
      if (!seen.has(k)) {
        seen.add(k);
        queue.push(next);
        assert.ok(seen.size < MAX_STATES, `walk exceeded ${MAX_STATES} states`);
      }
    }
  }
  return { states: seen.size, transitions, probes, stages, followUps: follow };
}
