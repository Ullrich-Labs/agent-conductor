// Engine acceptance checks 3 and 5: random sequences of facts, with the rules E1 to E18 checked after every step
// and every list of changes written to a real in-memory database of task 3 (E20). E19 has its own test
// (engine-combinations.test.ts); E10 is checked here from random states.
//
// A failing run prints its seed. Repeat it with ENGINE_SEED=<seed> node --test test/engine-random.test.ts

import assert from "node:assert/strict";
import test from "node:test";
import { defaultPolicy, type Fact, type Id, type Policy } from "../src/engine/index.ts";
import { DbMirror } from "./support/engine-db.ts";
import { checkDelivery, checkPass, checkState } from "./support/engine-rules.ts";
import { isOpenState, random, sha, World } from "./support/engine-world.ts";

const STEPS = Number(process.env.ENGINE_STEPS ?? 1500);
const SEEDS = process.env.ENGINE_SEED !== undefined ? [Number(process.env.ENGINE_SEED)] : [1, 2, 3, 4, 5, 6];
const MINUTE = 60_000;

class Sim {
  readonly w: World;
  readonly mirror: DbMirror | null;
  readonly rand: () => number;
  private head = 1;
  private obs = 1;
  last: Fact | null = null;
  readonly batchIds: Id[] = [];

  constructor(seed: number, withDb: boolean, policy?: (installationId: string) => Policy) {
    this.rand = random(seed);
    this.mirror = withDb ? new DbMirror() : null;
    const installation = this.mirror?.installationId() ?? "test-installation";
    this.w = new World(policy?.(installation) ?? smallPolicy(installation));
    this.w.mirror = this.mirror;
    const w = this.w;
    const p1 = w.addProject();
    const p2 = w.addProject();
    w.addHost("host-a", ["worker", "reviewer"]);
    w.addHost("host-b", ["worker", "reviewer"]);
    w.addHost("host-c", ["worker"]);
    for (let i = 0; i < 6; i++) w.addCard(p1, i % 3);
    for (let i = 0; i < 2; i++) w.addCard(p2);
    const b1 = w.addBatch(p1, 2);
    const b2 = w.addBatch(p1, 1);
    const b3 = w.addBatch(p2, 1);
    this.batchIds.push(b1, b2, b3);
    for (const c of [1, 2, 3, 4]) w.addMember(b1, c);
    w.addMember(b2, 5);
    w.addMember(b3, 7);
    w.addMember(b3, 8);
    w.addDependency(2, 1);
    w.addDependency(4, 3);
  }

  pick<T>(items: readonly T[]): T | undefined {
    return items.length === 0 ? undefined : items[Math.floor(this.rand() * items.length)];
  }

  chance(p: number): boolean {
    return this.rand() < p;
  }

  newSha(): string {
    return sha(this.head++);
  }

  /** The clock moves on, sometimes far, sometimes back. */
  tick(): void {
    const r = this.rand();
    if (r < 0.04) this.w.now -= Math.floor(this.rand() * 10 * MINUTE);
    else if (r < 0.15) this.w.now += Math.floor(this.rand() * 130 * MINUTE);
    else this.w.now += Math.floor(this.rand() * 2 * MINUTE);
  }

  /** A new task arrives and joins a batch of its project; a new batch when all are finished. */
  newCard(): void {
    const w = this.w;
    if ([...w.cards.values()].filter((c) => c.stage !== "done" && c.stage !== "dropped").length >= 14) return;
    const project = this.pick(w.projects)!;
    const card = w.addCard(project, Math.floor(this.rand() * 3));
    let batches = this.batchIds.filter((b) => w.batches.get(b)!.project_id === project && !["done", "stopped"].includes(w.batches.get(b)!.state));
    if (batches.length === 0) {
      const b = w.addBatch(project, 1 + Math.floor(this.rand() * 2));
      this.batchIds.push(b);
      batches = [b];
    }
    const batch = this.pick(batches)!;
    w.deliver({ type: "BatchCommand", batch_id: batch, command: "add", card_id: card });
    if (w.batches.get(batch)!.state === "draft") w.deliver({ type: "BatchCommand", batch_id: batch, command: "start" });
  }

  randomFact(): Fact | "host" | "card" {
    const w = this.w;
    const runs = [...w.runs.values()];
    const open = runs.filter((r) => isOpenState(r.state));
    const cards = [...w.cards.values()];
    const roll = this.rand();
    if (roll < 0.03 && this.last !== null) return this.last;
    if (roll < 0.5 && open.length > 0) return this.adapterFact(this.pick(open)!);
    if (roll < 0.56) {
      const closed = runs.filter((r) => !isOpenState(r.state));
      const run = this.pick(closed);
      if (run !== undefined) return this.adapterFact(run);
    }
    if (roll < 0.66) {
      const need = this.pick([...w.needs.values()].filter((n) => n.resolved_at === null));
      if (need !== undefined) {
        const option = this.chance(0.05) ? "nonsense" : (this.pick(need.options) ?? "nonsense");
        return { type: "OwnerDecision", need_id: need.id, option, note: this.chance(0.5) ? "please fix the naming" : null, user_id: this.chance(0.8) ? 1 : null };
      }
    }
    if (roll < 0.74) {
      const withPr = cards.filter((c) => c.pr_number !== null && c.stage !== "done" && c.stage !== "dropped");
      const card = (this.chance(0.8) ? this.pick(withPr) : undefined) ?? this.pick(cards)!;
      const state = this.pick(["open", "open", "open", "open", "merged", "closed"] as const)!;
      // Sometimes the number another card of the project already has (E20: one card per number).
      const taken = this.chance(0.1) ? this.takenPr(card.id) : undefined;
      const prNumber = taken ?? card.pr_number ?? 100 + card.id;
      return { type: "PullRequestObserved", card_id: card.id, number: prNumber, state, head_sha: state === "open" && this.chance(0.5) ? this.newSha() : (card.head_sha ?? this.newSha()) };
    }
    if (roll < 0.78) {
      const card = this.pick(cards)!;
      if (this.chance(0.4)) return { type: "TaskChanged", card_id: card.id, closed: true };
      const other = this.pick(cards.filter((c) => c.project_id === card.project_id && c.id !== card.id));
      if (other === undefined) return { type: "TaskChanged", card_id: card.id, closed: false };
      return { type: "TaskChanged", card_id: card.id, closed: false, dependencies: [{ card_id: other.id, stage: other.stage, cycle: this.reaches(other.id, card.id) }] };
    }
    if (roll < 0.86) {
      const batch = this.pick(this.batchIds)!;
      const command = this.pick(["start", "start", "pause", "resume", "stop", "add", "add", "remove"] as const)!;
      if (command === "add" || command === "remove") return { type: "BatchCommand", batch_id: batch, command, card_id: this.pick(cards)!.id };
      if (command === "stop" && this.chance(0.7)) return { type: "BatchCommand", batch_id: batch, command: "pause" };
      return { type: "BatchCommand", batch_id: batch, command };
    }
    if (roll < 0.89) return "host";
    if (roll < 0.93) return "card";
    // Facts that must not fit: a report with an unknown key or for another card, a superseded deadline.
    const run = this.pick(runs);
    if (run === undefined) return { type: "TaskChanged", card_id: 1, closed: false };
    const r2 = this.rand();
    const { launch_key } = run;
    if (r2 < 0.4) return { type: "RunReported", card_id: run.card_id, launch_key: `${launch_key}-unknown`, result: {} };
    if (r2 < 0.7) return { type: "RunReported", card_id: run.card_id === 1 ? 2 : 1, launch_key, result: this.result(run.kind, run.card_id) };
    return { type: "DeadlinePassed", run_id: run.id, deadline_at: (run.deadline_at ?? w.now) - 1 };
  }

  /** Whether `from` reaches `to` over dependencies. */
  reaches(from: Id, to: Id): boolean {
    const seen = new Set<Id>();
    const stack = [from];
    while (stack.length > 0) {
      const c = stack.pop()!;
      if (c === to) return true;
      if (seen.has(c)) continue;
      seen.add(c);
      for (const d of this.w.deps) if (d.card_id === c) stack.push(d.depends_on);
    }
    return false;
  }

  /** A pull request number another card of the same project already has, if any. */
  takenPr(cardId: Id): number | undefined {
    const card = this.w.cards.get(cardId)!;
    const others = [...this.w.cards.values()].filter((c) => c.id !== cardId && c.project_id === card.project_id && c.pr_number !== null);
    return this.pick(others)?.pr_number ?? undefined;
  }

  result(kind: string, cardId: Id): unknown {
    const card = this.w.cards.get(cardId)!;
    if (kind === "work") {
      const prNumber = (this.chance(0.08) ? this.takenPr(cardId) : undefined) ?? 100 + cardId;
      return { pr_number: prNumber, head_sha: this.newSha(), summary: "done" };
    }
    if (kind === "review") {
      const findings = this.chance(0.6) ? [{ severity: this.pick(["blocker", "major", "minor", "nit"] as const)!, title: "Check the error path", location: "src/x.ts:10" }] : [];
      return { verdict: this.chance(0.55) ? "changes" : "approve", reviewed_sha: this.chance(0.9) ? (card.head_sha ?? this.newSha()) : this.newSha(), findings };
    }
    const open = [...this.w.findings.values()].filter((f) => f.fixed_by_run_id === null && this.w.runs.get(f.run_id)!.card_id === cardId);
    return { head_sha: this.chance(0.9) ? this.newSha() : (card.head_sha ?? this.newSha()), addressed: open.filter(() => this.chance(0.8)).map((f) => f.id) };
  }

  adapterFact(run: { id: Id; card_id: Id; kind: string; state: string; launch_key: string; deadline_at: number | null; last_observation_id: string | null; observation_ids?: readonly string[]; cancel_requested_at: number | null }): Fact {
    const { id, launch_key } = run;
    // Sometimes a replay: of the last observation, or of an older one (E9).
    const obsId = () => {
      const r = this.rand();
      if (r < 0.1 && run.last_observation_id !== null) return run.last_observation_id;
      if (r < 0.2 && (run.observation_ids?.length ?? 0) > 0) return this.pick(run.observation_ids!)!;
      return `obs-${this.obs++}`;
    };
    switch (run.state) {
      case "reserved":
        return this.chance(0.9) ? { type: "StartSending", run_id: id } : { type: "StartConfirmed", run_id: id, external_ref: `agent-${id}` };
      case "starting":
        return this.pick<Fact>([
          { type: "StartConfirmed", run_id: id, external_ref: `agent-${id}` },
          { type: "StartConfirmed", run_id: id, external_ref: `agent-${id}` },
          { type: "StartConfirmed", run_id: id, external_ref: `agent-${id}` },
          { type: "StartRefused", run_id: id, error_class: "transient" },
          { type: "StartRefused", run_id: id, error_class: "permanent" },
          { type: "StartUnclear", run_id: id },
          { type: "RunReported", card_id: run.card_id, launch_key, result: this.result(run.kind, run.card_id) },
        ])!;
      case "unknown":
        return this.pick<Fact>([
          { type: "LookupFound", run_id: id, external_ref: `agent-${id}`, status: this.pick(["active", "idle", "errored", "gone"] as const)! },
          { type: "LookupNotFound", run_id: id },
          { type: "StartConfirmed", run_id: id, external_ref: `agent-${id}` },
          { type: "RunReported", card_id: run.card_id, launch_key, result: this.result(run.kind, run.card_id) },
        ])!;
      case "running": {
        if (run.cancel_requested_at !== null && this.chance(0.5)) return { type: "CancelConfirmed", run_id: id };
        const r = this.rand();
        if (r < 0.45) return { type: "RunReported", card_id: run.card_id, launch_key, result: this.result(run.kind, run.card_id) };
        if (r < 0.85) return { type: "RunObserved", run_id: id, observation_id: obsId(), status: this.pick(["active", "idle", "idle", "errored", "gone"] as const)! };
        return { type: "CancelConfirmed", run_id: id };
      }
      default:
        return this.pick<Fact>([
          { type: "StartConfirmed", run_id: id, external_ref: `agent-${id}` },
          { type: "RunObserved", run_id: id, observation_id: obsId(), status: "gone" },
          { type: "CancelConfirmed", run_id: id },
          { type: "DeadlinePassed", run_id: id, deadline_at: this.w.now },
          { type: "RunReported", card_id: run.card_id, launch_key, result: this.result(run.kind, run.card_id) },
        ])!;
    }
  }

  step(): void {
    this.tick();
    const fact = this.randomFact();
    if (fact === "card") {
      this.newCard();
    } else if (fact === "host") {
      const host = this.pick([...this.w.hosts.values()])!;
      this.w.setHostEnabled(host.id, !host.enabled);
    } else {
      this.w.deliver(fact);
      this.last = fact;
    }
    this.w.pass();
    checkState(this.w);
  }
}

/** Defaults, with a smaller fix-round limit so the limit is reached often. */
function smallPolicy(installation: string): Policy {
  return { ...defaultPolicy(installation), max_fix_rounds: 2 };
}

function runSeed(seed: number, steps: number): Sim {
  const sim = new Sim(seed, true);
  const check = random(seed ^ 0x5eed);
  sim.w.hooks = {
    afterDeliver: (w, d) => checkDelivery(w, d, check),
    afterPass: (w, p) => checkPass(w, p, check),
  };
  let step = 0;
  try {
    // Start the batches, then play.
    for (const b of sim.batchIds) sim.w.deliver({ type: "BatchCommand", batch_id: b, command: "start" });
    sim.w.pass();
    for (step = 1; step <= steps; step++) {
      sim.step();
      if (step % 100 === 0) sim.mirror!.compare(sim.w);
    }
    sim.mirror!.compare(sim.w);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`seed ${seed}, step ${step}: ${message}\nRepeat: ENGINE_SEED=${seed} node --test test/engine-random.test.ts`, { cause: error });
  }
  return sim;
}

test("E1-E18 and E20 hold after every step of random fact sequences", () => {
  const totals = new Map<string, number>();
  let runs = 0;
  let done = 0;
  let prConflicts = 0;
  for (const seed of SEEDS) {
    const sim = runSeed(seed, STEPS);
    runs += sim.w.runs.size;
    prConflicts += [...sim.w.runs.values()].filter((r) => r.error_class === "pr_conflict").length;
    done += [...sim.w.cards.values()].filter((c) => c.stage === "done").length;
    for (const [k, v] of sim.w.stats) totals.set(k, (totals.get(k) ?? 0) + v);
  }
  const applied = [...totals].filter(([k]) => k.startsWith("applied:")).reduce((s, [, v]) => s + v, 0);
  if (process.env.ENGINE_STATS) console.log([...totals].sort().map(([k, v]) => `${k} ${v}`).join("\n"));
  console.log(`random: ${SEEDS.length} seeds x ${STEPS} steps, ${applied} change lists written to the database, ${runs} runs, ${done} cards done`);
  // The sequences reach the interesting places.
  for (const key of ["applied:RunReported", "applied:DeadlinePassed", "applied:OwnerDecision", "applied:Granted", "applied:CannotPlace", "applied:BatchStuck", "applied:PullRequestObserved", "applied:LookupFound", "applied:TaskChanged", "applied:HostChanged", "none:PullRequestObserved:pr_conflict", "none:RunObserved:duplicate"]) {
    assert.ok((totals.get(key) ?? 0) > 0, `no ${key} in the random runs`);
  }
  // A work report naming another card's pull request reached the database as a failed run, not a refused write.
  if (SEEDS.length > 1) assert.ok(prConflicts > 0, "no work report with a taken pull request number in the random runs");
});

test("E10: merged and task closed end in done in either order; StartConfirmed after StartUnclear runs once", () => {
  let checkedMerge = 0;
  let checkedUnclear = 0;
  for (const seed of [11, 12, 13, 14, 15, 16, 17, 18]) {
    const sim = new Sim(seed, false);
    for (const b of sim.batchIds) sim.w.deliver({ type: "BatchCommand", batch_id: b, command: "start" });
    for (let step = 0; step < 400; step++) {
      sim.step();
      if (step % 20 !== 0) continue;
      for (const card of sim.w.cards.values()) {
        if (card.stage === "done" || card.stage === "dropped" || card.pr_number === null) continue;
        const merged: Fact = { type: "PullRequestObserved", card_id: card.id, number: card.pr_number, state: "merged", head_sha: card.head_sha! };
        const closed: Fact = { type: "TaskChanged", card_id: card.id, closed: true };
        for (const order of [[merged, closed], [closed, merged]]) {
          const w = sim.w.clone();
          for (const f of order) w.deliver(f);
          assert.equal(w.cards.get(card.id)!.stage, "done", `seed ${seed}: card ${card.id} after ${order.map((f) => f.type).join(", ")}`);
          checkedMerge++;
        }
      }
      for (const run of sim.w.runs.values()) {
        if (run.state !== "starting") continue;
        const w = sim.w.clone();
        w.deliver({ type: "StartUnclear", run_id: run.id });
        w.deliver({ type: "StartConfirmed", run_id: run.id, external_ref: "agent" });
        w.pass();
        assert.equal(w.runs.get(run.id)!.state, "running", `seed ${seed}: run ${run.id}`);
        assert.equal([...w.runs.values()].filter((r) => r.card_id === run.card_id && isOpenState(r.state)).length, 1);
        checkedUnclear++;
      }
    }
  }
  assert.ok(checkedMerge > 0 && checkedUnclear > 0, `checked ${checkedMerge} merge orders and ${checkedUnclear} unclear starts`);
});
