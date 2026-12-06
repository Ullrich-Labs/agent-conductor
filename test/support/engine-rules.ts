// The rules of engine.md section 9, as checks on the engine world. Shared by the random-sequence tests and the
// walk. Each check throws an AssertionError naming the rule. Not a test file itself.

import assert from "node:assert/strict";
import {
  apply,
  assign,
  due,
  type AgentKind,
  type ApplyResult,
  type CardStage,
  type Change,
  type View,
} from "../../src/engine/index.ts";
import { isOpenState, type Delivery, type Pass, type World } from "./engine-world.ts";

const ROLE: Record<string, string> = { work: "worker", fix: "worker", review: "reviewer", gate: "gate" };
const SLOT_KINDS = new Set(["work", "review", "fix", "gate"]);
const AGENT_KINDS: AgentKind[] = ["work", "review", "fix"];
/** Error classes of a succeeded run whose report did not move the card: a try of the step, not its end. */
const NOT_COUNTED = new Set(["stale_commit", "same_head", "stage_moved", "fix_unverified", "work_unverified"]);
const GRANTS = new Set(["attempts_used:one_more", "pr_not_observed:rerun_work", "fix_not_published:rerun_fix", "run_failed:retry", "run_overdue:cancel_retry"]);

function fail(rule: string, message: string): never {
  assert.fail(`${rule}: ${message}`);
}

/** Rules that hold in every state: E1, E2, E6, E14, E15, E16. */
export function checkState(w: World): void {
  const openByCard = new Map<number, number>();
  for (const r of w.runs.values()) if (isOpenState(r.state)) openByCard.set(r.card_id, (openByCard.get(r.card_id) ?? 0) + 1);
  for (const [card, n] of openByCard) if (n > 1) fail("E1", `card ${card} has ${n} open runs`);

  // E2: leases per server and role never exceed its slots; an open slot run holds exactly one lease.
  const leasesOf = new Map<number, number>();
  for (const [slot, run] of w.leases) {
    const r = w.runs.get(run)!;
    if (!isOpenState(r.state)) fail("E2", `closed run ${run} holds slot ${slot}`);
    if (ROLE[r.kind] !== w.slots.get(slot)!.role) fail("E2", `run ${run} (${r.kind}) holds a ${w.slots.get(slot)!.role} slot`);
    leasesOf.set(run, (leasesOf.get(run) ?? 0) + 1);
  }
  for (const r of w.runs.values()) {
    const held = leasesOf.get(r.id) ?? 0;
    if (isOpenState(r.state) && SLOT_KINDS.has(r.kind) && held !== 1) fail("E2", `open run ${r.id} holds ${held} leases`);
    if (!isOpenState(r.state) && held !== 0) fail("E2", `closed run ${r.id} holds a lease`);
  }

  for (const b of w.batches.values()) {
    const open = w.openRunsOfBatch(b.id).length;
    if (open > b.parallel_limit) fail("E6", `batch ${b.id} has ${open} open runs, limit ${b.parallel_limit}`);
    const members = [...w.members.values()].filter((m) => m.batch_id === b.id && m.state !== "removed");
    if (b.state === "done") {
      if (members.some((m) => m.state !== "finished")) fail("E15", `batch ${b.id} is done with an unfinished card`);
      const cards = new Set(members.map((m) => m.card_id));
      if ([...w.runs.values()].some((r) => cards.has(r.card_id) && isOpenState(r.state))) fail("E15", `batch ${b.id} is done with an open run`);
    }
  }

  for (const c of w.cards.values()) {
    const needs = [...w.needs.values()].filter((n) => n.card_id === c.id);
    const open = needs.filter((n) => n.resolved_at === null);
    if ((c.hold === "owner") !== (open.length > 0)) fail("E16", `card ${c.id} hold ${c.hold} with ${open.length} open entries`);
    const kinds = new Set(open.map((n) => n.kind));
    if (kinds.size !== open.length) fail("E16", `card ${c.id} has two open entries of one kind`);
    // Section 5: ready_to_merge only with a pull request number; in merge without one, the card waits for it.
    if (kinds.has("ready_to_merge") && c.pr_number === null) fail("section 5", `card ${c.id} is ready to merge without a pull request`);
    if (c.stage === "merge" && c.pr_number === null && !kinds.has("awaiting_pr")) fail("section 5", `card ${c.id} is in merge without a pull request and waits for none`);

    // E14: without an owner decision, fix runs <= max_fix_rounds and tries of a kind in the current step (since
    // the last succeeded run that moved the card) <= max_attempts. Each granting decision about a try of that kind
    // in this step allows one more.
    const resolved = (kind: string, option: string) => needs.filter((n) => n.kind === kind && n.resolution === option).length;
    const runs = [...w.runs.values()].filter((r) => r.card_id === c.id);
    const fixRows = runs.filter((r) => r.kind === "fix").length;
    if (fixRows > w.policy.max_fix_rounds + resolved("fix_rounds_used", "one_more") + resolved("fix_not_published", "rerun_fix")) fail("E14", `card ${c.id} has ${fixRows} fix runs`);
    const stepStart = runs.reduce((m, r) => (r.state === "succeeded" && !NOT_COUNTED.has(r.error_class ?? "") ? Math.max(m, r.id) : m), 0);
    for (const kind of AGENT_KINDS) {
      const tries = runs.filter((r) => r.kind === kind && r.id > stepStart && !(kind === "review" &&
        (r.error_class === "stale_commit" || r.error_class === "stage_moved"))).length;
      // A grant counts for the kind of the run its entry is about, in that run's step (needs_owner.run_id).
      const grants = needs.filter((n) => {
        if (!GRANTS.has(`${n.kind}:${n.resolution}`)) return false;
        if (n.run_id == null) return true;
        const about = runs.find((r) => r.id === n.run_id);
        return about !== undefined && about.kind === kind && about.id > stepStart;
      }).length;
      if (tries > w.policy.max_attempts[kind] + grants) fail("E14", `card ${c.id} has ${tries} ${kind} tries in this step`);
    }
  }
}

/** Stage moves allowed by section 5 and E13. */
const MOVES: Record<CardStage, CardStage[]> = {
  up_next: ["working", "done", "dropped"],
  working: ["review", "done", "dropped"],
  review: ["merge", "fix", "done", "dropped"],
  fix: ["review", "done", "dropped"],
  gate: ["merge", "done", "dropped"],
  merge: ["done", "review", "fix", "dropped"],
  done: [],
  dropped: [],
};

function strip(result: ApplyResult): unknown {
  const TIME = new Set(["at", "deadline_at", "cancel_requested_at"]);
  return JSON.parse(JSON.stringify(result, (key, value: unknown) => (TIME.has(key) ? undefined : value)));
}

function shuffle<T>(items: readonly T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export function shuffledView(view: View, rand: () => number): View {
  return {
    ...view,
    runs: shuffle(view.runs, rand),
    findings: shuffle(view.findings, rand),
    needs: shuffle(view.needs, rand),
    dependencies: shuffle(view.dependencies, rand),
    batch: view.batch === null ? null : {
      ...view.batch,
      members: shuffle(view.batch.members, rand),
      open_runs: shuffle(view.batch.open_runs, rand),
      needs: shuffle(view.batch.needs, rand),
    },
  };
}

/**
 * Rules about one applied fact: E13 (stage moves), E11 (deadlines never close an unknown run), E17 (a stale
 * approval does not move the card), E9 (twice is once; closed is closed), E8 (shuffled input lists) and E18 (now
 * only stamps times and deadlines).
 */
export function checkDelivery(w: World, d: Delivery, rand: () => number, full = true): void {
  const { fact, view, result } = d;
  for (const c of result.changes) {
    if (c.type === "card_stage" && !MOVES[c.from].includes(c.to)) fail("E13", `card ${c.card_id} moved ${c.from} -> ${c.to} on ${fact.type}`);
    if (c.type === "card_stage" && c.from === "up_next" && c.to === "working" &&
        !result.changes.some((x) => x.type === "run_reserve" && x.kind === "work")) {
      fail("E13", `card ${c.card_id} went to working without a work run`);
    }
  }

  // E14: a succeeded run whose report did not move the card cannot reset the step budget.
  if (fact.type === "RunReported" && view.card !== null && !["done", "dropped"].includes(view.card.stage)) {
    const moved = result.changes.some((c) => c.type === "card_stage");
    for (const c of result.changes) {
      if (c.type === "run_state" && c.to === "succeeded" && !moved && !NOT_COUNTED.has(c.patch.error_class ?? "")) {
        fail("E14", `run ${c.run_id} succeeded without moving card ${view.card.id} and ends the step`);
      }
    }
  }

  if (fact.type === "DeadlinePassed") {
    const run = view.runs.find((r) => r.id === fact.run_id);
    if (run !== undefined && run.deadline_at !== fact.deadline_at && result.changes.length > 0) {
      fail("E9", `a superseded deadline of run ${run.id} changed something`);
    }
    if (run?.state === "unknown") {
      const after = w.runs.get(fact.run_id)!;
      if (!isOpenState(after.state)) fail("E11", `DeadlinePassed closed unknown run ${run.id}`);
      if (result.changes.some((c) => c.type === "run_reserve")) fail("E11", `DeadlinePassed reserved a second run`);
    }
  }

  if (fact.type === "RunReported" && view.card !== null) {
    const run = view.runs.find((r) => r.launch_key === fact.launch_key);
    const reported = fact.result as { reviewed_sha?: string } | null;
    if (run?.kind === "review" && reported !== null && typeof reported === "object" && reported.reviewed_sha !== view.card.head_sha) {
      if (result.changes.some((c) => c.type === "card_stage")) fail("E17", `a review of an older commit moved card ${view.card.id}`);
    }
  }

  if ("run_id" in fact) {
    const run = view.runs.find((r) => r.id === fact.run_id);
    if (run !== undefined && !isOpenState(run.state) && result.changes.length > 0) fail("E9", `${fact.type} about closed run ${run.id} changed something`);
  }
  if (!full) return;

  // E9: the same fact again changes nothing.
  const again = apply(w.viewFor(fact), fact, w.now, w.policy);
  if (again.changes.length > 0) fail("E9", `${fact.type} applied twice changed ${again.changes.map((c) => c.type).join(", ")}`);
  // E8: shuffled lists give the same output.
  const shuffled = apply(shuffledView(view, rand), fact, d.now, w.policy);
  assert.deepEqual(shuffled, result, `E8: apply depends on list order (${fact.type})`);

  // E18: another now changes only stamped times and deadlines.
  const later = apply(view, fact, d.now + 7_777_777, w.policy);
  assert.deepEqual(strip(later), strip(result), `E18: apply depends on now (${fact.type})`);
}

/** Rules about one scheduler pass: E1, E3, E4, E5, E7, E8, E12, and E18 for due. */
export function checkPass(w: World, p: Pass, rand: () => number, full = true): void {
  const b = p.before;
  const { grants, waits } = p.result;
  const granted = new Set<number>();
  for (const g of grants) {
    if (granted.has(g.card_id)) fail("E1", `card ${g.card_id} got two grants in one pass`);
    granted.add(g.card_id);
    const card = b.cards.get(g.card_id)!;
    if (card.hold !== "none") fail("E3", `held card ${g.card_id} was granted`);
    if (b.batches.get(g.batch_id)?.state !== "running") fail("E3", `card ${g.card_id} granted in a batch that is not running`);
    if (g.kind === "work") {
      const view = b.cardView(g.card_id);
      // Only a dropped dependency the owner waived (card_dependency.waived_at) stops blocking.
      for (const dep of view.dependencies) {
        if (dep.stage !== "done" && !(dep.stage === "dropped" && dep.waived === true)) fail("E4", `card ${g.card_id} granted work while card ${dep.card_id} is ${dep.stage}`);
      }
    }
    if (g.kind === "review") {
      const latest = [...b.runs.values()].filter((r) => r.card_id === g.card_id && (r.kind === "work" || r.kind === "fix") && r.host_id !== null)
        .sort((x, y) => y.id - x.id)[0];
      if (latest !== undefined && latest.host_id === g.host_id) fail("E5", `review of card ${g.card_id} on its worker's server`);
    }
  }

  // E7: no work grant takes a slot a waiting fix could have used; no review or work grant takes the last batch
  // place while a fix of that batch waits for it.
  const reasons = new Map(waits.map((x) => [x.card_id, x.reason]));
  for (const fixWant of p.wants.filter((x) => x.need === "fix" && x.blocked === null && x.card_id !== null && !granted.has(x.card_id))) {
    const reason = reasons.get(fixWant.card_id!);
    if (reason === "no_free_slot" || reason === "fix_server_busy") {
      for (const g of grants.filter((x) => x.kind === "work")) {
        const agentHost = fixWant.run?.agent_host_id ?? null;
        const agentUsable = agentHost !== null && p.slots.some((s) => s.host_id === agentHost && s.role === "worker" && s.host_enabled);
        if (!agentUsable || g.host_id === agentHost) fail("E7", `work for card ${g.card_id} took a slot the fix of card ${fixWant.card_id} could use`);
      }
    }
    if (reason === "batch_limit" && grants.some((g) => g.kind !== "fix" && g.batch_id === fixWant.batch_id)) {
      fail("E7", `a review or work grant took the last place of batch ${fixWant.batch_id} before a fix`);
    }
  }

  // E8: the scheduler ignores the order of its input lists.
  if (full) {
  const again = assign(shuffleList(p.wants, rand), shuffleList(p.slots, rand), shuffleList(p.batches, rand), w.policy);
  assert.deepEqual(again, p.result, "E8: assign depends on list order");
  }

  // E12: no silent stall.
  const possible = new Set(["no_free_slot", "fix_server_busy", "reviewer_server_excluded", "fix_publication", "work_publication", "pr_unobserved"]);
  for (const batch of w.batches.values()) {
    if (batch.state !== "running") continue;
    const cards = new Set([...w.members.values()].filter((m) => m.batch_id === batch.id && (m.state === "queued" || m.state === "active")).map((m) => m.card_id));
    const openRun = [...w.runs.values()].some((r) => cards.has(r.card_id) && isOpenState(r.state) && r.deadline_at !== null);
    const openNeed = [...w.needs.values()].some((n) => n.resolved_at === null && (n.batch_id === batch.id || (n.card_id !== null && cards.has(n.card_id))));
    const waiting = waits.some((x) => cards.has(x.card_id) && possible.has(x.reason));
    if (!openRun && !openNeed && !waiting) fail("E12", `running batch ${batch.id} has no open run, possible grant or open entry`);
  }

  // E18: due with an earlier now returns nothing a later now would not.
  if (!full) return;
  const runs = [...w.runs.values()];
  const early = due(runs, w.now);
  const lateIds = new Set(due(runs, w.now + 1 + Math.floor(rand() * 1_000_000)).map((f) => `${f.run_id}:${f.deadline_at}`));
  for (const f of early) if (!lateIds.has(`${f.run_id}:${f.deadline_at}`)) fail("E18", `due is not monotone in now`);
}

function shuffleList<T>(items: readonly T[], rand: () => number): T[] {
  return shuffle(items, rand);
}

/** The changes a list holds, by type, for statistics. */
export function changeTypes(changes: readonly Change[]): string[] {
  return changes.map((c) => c.type);
}
