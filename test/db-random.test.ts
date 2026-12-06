// Acceptance check 3: 10,000 random valid changes through the data-access layer, then rules 7, 19 and 20 (and
// 13) are verified on the tables. The driver below stands in for the deciding functions of task 4: it picks a
// valid change from the current state, which it reads from the tables (never from the log), and writes the
// change with its slot, outbox and batch effects in one transaction. A shadow record of every state change it
// made is compared with the log tables at the end.
//
// Repeat a failing run with DB_RANDOM_SEED=<seed> node --test test/db-random.test.ts

import assert from "node:assert/strict";
import test from "node:test";
import * as db from "../src/db/index.ts";
import type { BatchRow, CardRow, CardStage, Db, RunKind, RunRow, RunState, SlotRole } from "../src/db/index.ts";
import { memoryDb, random } from "./support/db.ts";

const STEPS = 10_000;
const SEED = Number(process.env.DB_RANDOM_SEED ?? 20261206);
const SHA = (n: number) => n.toString(16).padStart(40, "0");

const ROLE: Partial<Record<RunKind, SlotRole>> = { work: "worker", fix: "worker", review: "reviewer", gate: "gate" };
const STAGE_FOR_KIND: Partial<Record<RunKind, CardStage>> = {
  work: "working",
  review: "review",
  fix: "fix",
  gate: "gate",
  merge: "merge",
};
const NEXT_STATES: Record<RunState, RunState[]> = {
  reserved: ["starting", "cancelled"],
  starting: ["running", "failed", "unknown"],
  unknown: ["running", "failed"],
  running: ["succeeded", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
};
const OPEN_STAGES: CardStage[] = ["up_next", "working", "review", "fix", "gate", "merge"];

interface Shadow {
  runStates: Map<number, RunState[]>;
  cardStages: Map<number, CardStage[]>;
}

class Driver {
  readonly conn: Db = memoryDb();
  readonly shadow: Shadow = { runStates: new Map(), cardStages: new Map() };
  readonly rand: () => number;
  readonly counts = new Map<string, number>();
  now = 1_000_000;
  clockJumps = 0;
  user = 0;
  projects: number[] = [];
  nextKey = 1;

  constructor(seed: number) {
    this.rand = random(seed);
    const at = this.now;
    this.user = db.insertUser(this.conn, "owner", at);
    for (const name of ["one", "two"]) this.projects.push(db.insertProject(this.conn, { name, repo: `acme/${name}` }, at));
    for (const name of ["host-a", "host-b", "host-c"]) {
      const host = db.insertHost(this.conn, { name }, at, this.user);
      for (const role of ["worker", "worker", "reviewer", "gate"] as const) db.addSlot(this.conn, host, role, at, this.user);
    }
  }

  pick<T>(items: readonly T[]): T | undefined {
    return items.length === 0 ? undefined : items[Math.floor(this.rand() * items.length)];
  }

  /** The time for the next change. Sometimes the clock jumps back. */
  tick(): number {
    this.now += 1 + Math.floor(this.rand() * 1000);
    if (this.rand() < 0.03) {
      this.clockJumps++;
      return this.now - Math.floor(this.rand() * 5000);
    }
    return this.now;
  }

  rows<T>(sql: string, params: Record<string, number | string> = {}): T[] {
    return db.all<T>(this.conn, sql, params);
  }

  /** One random row of a query whose rows have an id, without loading them all. */
  pickRow<T>(sql: string, params: Record<string, number | string> = {}): T | undefined {
    const n = db.one<{ n: number }>(this.conn, `SELECT count(*) AS n FROM (${sql})`, params)!.n;
    if (n === 0) return undefined;
    return db.one<T>(this.conn, `SELECT * FROM (${sql}) ORDER BY id LIMIT 1 OFFSET :offset`, {
      ...params,
      offset: Math.floor(this.rand() * n),
    });
  }

  /** Runs one random change. Returns its name, or undefined when the chosen change had no candidate. */
  step(): string | undefined {
    const ops: [number, () => boolean, string][] = [
      [4, () => this.newCard(), "newCard"],
      [1, () => this.newBatch(), "newBatch"],
      [4, () => this.addToBatch(), "addToBatch"],
      [2, () => this.startBatch(), "startBatch"],
      [1, () => this.pauseOrResume(), "pauseOrResume"],
      [10, () => this.reserve(), "reserve"],
      [12, () => this.advanceRun(), "advanceRun"],
      [3, () => this.finishCard(), "finishCard"],
      [1, () => this.removeFromBatch(), "removeFromBatch"],
      [0.3, () => this.stopBatch(), "stopBatch"],
      [1, () => this.toggleHold(), "toggleHold"],
      [1, () => this.moveStage(), "moveStage"],
      [1, () => this.changeWaitingOn(), "changeWaitingOn"],
      [1, () => this.changeSlots(), "changeSlots"],
      [2, () => this.outboxChange(), "outboxChange"],
      [0.3, () => this.settingChange(), "settingChange"],
      [0.5, () => this.batchNeedsOwner(), "batchNeedsOwner"],
      [0.5, () => this.finding(), "finding"],
    ];
    let roll = this.rand() * ops.reduce((sum, [weight]) => sum + weight, 0);
    for (const [weight, op, name] of ops) {
      roll -= weight;
      if (roll <= 0) {
        if (!op()) return undefined;
        this.counts.set(name, (this.counts.get(name) ?? 0) + 1);
        return name;
      }
    }
    return undefined;
  }

  // Cards and batches -----------------------------------------------------------------------------------------

  newCard(): boolean {
    if (this.rows("SELECT id FROM card WHERE stage NOT IN ('done', 'dropped')").length >= 40) return false;
    const taskNo = this.nextKey++;
    const id = db.insertCard(
      this.conn,
      { project_id: this.pick(this.projects)!, source_key: `${taskNo}`, title: `Task ${taskNo}`, url: `https://github.com/acme/one/issues/${taskNo}`, waiting_on: "slot" },
      this.tick(),
      "driver",
    );
    this.shadow.cardStages.set(id, ["up_next"]);
    return true;
  }

  newBatch(): boolean {
    const project = this.pick(this.projects)!;
    const unfinished = this.rows("SELECT id FROM batch WHERE project_id = :p AND state IN ('draft', 'running', 'paused')", { p: project });
    if (unfinished.length >= 3) return false;
    db.insertBatch(this.conn, { project_id: project, name: "batch", parallel_limit: 1 + Math.floor(this.rand() * 3) }, this.tick());
    return true;
  }

  addToBatch(): boolean {
    const batch = this.pickRow<BatchRow>("SELECT * FROM batch WHERE state IN ('draft', 'running', 'paused')");
    if (batch === undefined) return false;
    const card = this.pickRow<CardRow>(
        `SELECT * FROM card c WHERE project_id = :p AND stage NOT IN ('done', 'dropped')
           AND NOT EXISTS (SELECT 1 FROM batch_card m WHERE m.card_id = c.id AND m.state IN ('queued', 'active'))`,
        { p: batch.project_id },
      );
    if (card === undefined) return false;
    db.addCardToBatch(this.conn, { batch_id: batch.id, card_id: card.id }, this.tick());
    return true;
  }

  startBatch(): boolean {
    const batch = this.pickRow<BatchRow>(
        "SELECT * FROM batch b WHERE state = 'draft' AND EXISTS (SELECT 1 FROM batch_card m WHERE m.batch_id = b.id AND m.state = 'queued')",
      );
    if (batch === undefined) return false;
    db.setBatchState(this.conn, batch.id, "running", this.tick());
    return true;
  }

  pauseOrResume(): boolean {
    const batch = this.pickRow<BatchRow>("SELECT * FROM batch WHERE state IN ('running', 'paused')");
    if (batch === undefined) return false;
    db.setBatchState(this.conn, batch.id, batch.state === "running" ? "paused" : "running", this.tick());
    return true;
  }

  /** Rule 20, the function's part: a started batch is done in the same change as its last membership ends. */
  completeBatchIfEmpty(batchId: number, at: number): void {
    const batch = db.getBatch(this.conn, batchId)!;
    if (batch.state !== "running" && batch.state !== "paused") return;
    const open = db.listBatchCards(this.conn, batchId).filter((m) => m.state === "queued" || m.state === "active");
    if (open.length === 0) db.setBatchState(this.conn, batchId, "done", at);
  }

  finishCard(): boolean {
    if (this.rand() < 0.2) return this.closeTask();
    const member = this.pickRow<{ id: number; batch_id: number; card_id: number; stage: CardStage }>(
        `SELECT m.id, m.batch_id, m.card_id, c.stage FROM batch_card m JOIN card c ON c.id = m.card_id
         WHERE m.state IN ('queued', 'active') AND c.stage NOT IN ('done', 'dropped')
           AND NOT EXISTS (SELECT 1 FROM run r WHERE r.card_id = c.id AND r.state IN ('reserved', 'starting', 'running', 'unknown'))`,
      );
    if (member === undefined) return false;
    const at = this.tick();
    const stage: CardStage = this.rand() < 0.75 ? "done" : "dropped";
    db.transaction(this.conn, () => {
      this.setStage(member.card_id, stage, at);
      if (db.getCard(this.conn, member.card_id)!.hold !== "none") this.clearHold(member.card_id, at);
      db.setBatchCardState(this.conn, member.id, "finished");
      this.completeBatchIfEmpty(member.batch_id, at);
    });
    return true;
  }

  /** The task was closed outside any batch. */
  closeTask(): boolean {
    const card = this.pickRow<CardRow>(
      `SELECT * FROM card c WHERE stage NOT IN ('done', 'dropped')
         AND NOT EXISTS (SELECT 1 FROM batch_card m WHERE m.card_id = c.id AND m.state IN ('queued', 'active'))
         AND NOT EXISTS (SELECT 1 FROM run r WHERE r.card_id = c.id AND r.state IN ('reserved', 'starting', 'running', 'unknown'))`,
    );
    if (card === undefined) return false;
    const at = this.tick();
    db.transaction(this.conn, () => {
      this.setStage(card.id, this.rand() < 0.5 ? "done" : "dropped", at);
      if (card.hold !== "none") this.clearHold(card.id, at);
    });
    return true;
  }

  removeFromBatch(): boolean {
    const member = this.pickRow<{ id: number; batch_id: number }>(
        `SELECT m.id, m.batch_id FROM batch_card m WHERE m.state = 'queued'
           AND NOT EXISTS (SELECT 1 FROM run r WHERE r.card_id = m.card_id AND r.state IN ('reserved', 'starting', 'running', 'unknown'))`,
      );
    if (member === undefined) return false;
    const at = this.tick();
    db.transaction(this.conn, () => {
      db.setBatchCardState(this.conn, member.id, "removed");
      this.completeBatchIfEmpty(member.batch_id, at);
    });
    return true;
  }

  stopBatch(): boolean {
    const batch = this.pickRow<BatchRow>("SELECT * FROM batch WHERE state IN ('running', 'paused')");
    if (batch === undefined) return false;
    const at = this.tick();
    db.transaction(this.conn, () => {
      for (const member of db.listBatchCards(this.conn, batch.id)) {
        if (member.state !== "queued" && member.state !== "active") continue;
        const open = db.getOpenRun(this.conn, member.card_id);
        if (open !== undefined) this.transition(open, "cancelled", at, "batch stopped");
        db.setBatchCardState(this.conn, member.id, "removed");
      }
      db.setBatchState(this.conn, batch.id, "stopped", at);
    });
    return true;
  }

  // Runs ----------------------------------------------------------------------------------------------------

  reserve(): boolean {
    const member = this.pickRow<{ id: number; card_id: number; state: string; batch_id: number }>(
        `SELECT m.id, m.card_id, m.state, m.batch_id FROM batch_card m
         JOIN batch b ON b.id = m.batch_id JOIN card c ON c.id = m.card_id
         WHERE m.state IN ('queued', 'active') AND b.state = 'running' AND c.hold = 'none'
           AND c.stage NOT IN ('done', 'dropped')
           AND NOT EXISTS (SELECT 1 FROM run r WHERE r.card_id = c.id AND r.state IN ('reserved', 'starting', 'running', 'unknown'))`,
      );
    if (member === undefined) return false;
    const kind = this.pick<RunKind>(["work", "work", "review", "review", "fix", "fix", "gate", "merge", "triage"])!;
    const role = ROLE[kind];
    const slot = role === undefined ? undefined : this.pick(db.listFreeSlots(this.conn, role));
    if (role !== undefined && slot === undefined) return false;
    const at = this.tick();
    db.transaction(this.conn, () => {
      const run = db.reserveRun(this.conn, { card_id: member.card_id, kind, deadline_at: at + 120_000, host_id: slot?.host_id ?? null, runtime: "test", model: "model-a", effort: "high" }, at);
      if (slot !== undefined) db.acquireLease(this.conn, slot.id, run.id, at);
      const launch = run.launch_key;
      assert.notEqual(db.enqueueOutbox(this.conn, { kind: "launch", dedupe_key: launch, payload: { run: run.id }, run_id: run.id, card_id: member.card_id }, at), null);
      if (member.state === "queued") db.setBatchCardState(this.conn, member.id, "active");
      const stage = STAGE_FOR_KIND[kind];
      if (stage !== undefined && db.getCard(this.conn, member.card_id)!.stage !== stage) this.setStage(member.card_id, stage, at, "agent");
      else db.setCardWaitingOn(this.conn, member.card_id, "agent", at);
      this.shadow.runStates.set(run.id, ["reserved"]);
    });
    return true;
  }

  advanceRun(): boolean {
    const run = this.pick(db.listOpenRuns(this.conn));
    if (run === undefined) return false;
    const to = this.pick(NEXT_STATES[run.state])!;
    const at = this.tick();
    db.transaction(this.conn, () => {
      if (to === "starting") {
        const launch = db.getOutboxByKey(this.conn, run.launch_key)!;
        assert.equal(db.moveOutbox(this.conn, launch.id, "pending", "sending", { attempts: launch.attempts + 1 }), true);
      }
      this.transition(run, to, at, `driver:${to}`);
    });
    return true;
  }

  transition(run: RunRow, to: RunState, at: number, cause: string): void {
    const patch: db.RunPatch = db.OPEN_RUN_STATES.includes(to)
      ? { deadline_at: at + 60_000 + Math.floor(this.rand() * 60_000) }
      : to === "succeeded"
        ? { result: { summary: "done", run: run.id }, head_sha: SHA(run.id), tokens_in: Math.floor(this.rand() * 1e5), tokens_out: Math.floor(this.rand() * 1e4), cost: this.rand() }
        : { error_class: to === "failed" ? "transient" : null };
    if (to === "running") patch.external_ref = `ref-${run.id}`;
    db.transitionRun(this.conn, run.id, to, at, cause, patch);
    this.shadow.runStates.get(run.id)!.push(to);
  }

  // Card fields -----------------------------------------------------------------------------------------------

  setStage(cardId: number, stage: CardStage, at: number, waitingOn: db.WaitingOn = "nothing"): void {
    db.setCardStage(this.conn, cardId, { stage, waiting_on: waitingOn, at, actor: "driver" });
    this.shadow.cardStages.get(cardId)!.push(stage);
  }

  clearHold(cardId: number, at: number): void {
    for (const entry of db.listOpenNeedsOwnerFor(this.conn, { card_id: cardId })) {
      db.resolveNeedsOwner(this.conn, entry.id, { resolution: "cleared", resolved_by: this.user, at });
    }
    db.setCardHold(this.conn, cardId, { hold: "none", at, actor: "driver" });
  }

  toggleHold(): boolean {
    const card = this.pickRow<CardRow>("SELECT * FROM card WHERE stage NOT IN ('done', 'dropped')");
    if (card === undefined) return false;
    const at = this.tick();
    db.transaction(this.conn, () => {
      if (card.hold !== "none") return this.clearHold(card.id, at);
      if (this.rand() < 0.5) {
        db.setCardHold(this.conn, card.id, { hold: "blocked", reason: "dependency", at, actor: "driver" });
        return;
      }
      const cause = db.recordEvent(this.conn, { at, kind: "run.failed", card_id: card.id, actor: "driver" });
      const entry = db.openNeedsOwner(this.conn, { card_id: card.id, kind: "run_failed", reason: "Agent ended with an error", options: ["retry", "drop"], cause_event_id: cause }, at);
      db.setCardHold(this.conn, card.id, { hold: "owner", reason: "needs you", at, actor: "driver" });
      const alert = db.alertDedupeKey(entry);
      assert.notEqual(db.enqueueOutbox(this.conn, { kind: "alert", dedupe_key: alert, payload: { entry }, card_id: card.id }, at), null);
      db.recordOwnerAction(this.conn, { user_id: this.user, kind: "look", card_id: card.id, needs_owner_id: entry, at });
    });
    return true;
  }

  moveStage(): boolean {
    const card = this.pickRow<CardRow>(
        `SELECT * FROM card c WHERE stage NOT IN ('done', 'dropped')
           AND NOT EXISTS (SELECT 1 FROM run r WHERE r.card_id = c.id AND r.state IN ('reserved', 'starting', 'running', 'unknown'))`,
      );
    if (card === undefined) return false;
    const stage = this.pick(OPEN_STAGES.filter((s) => s !== card.stage))!;
    this.setStage(card.id, stage, this.tick(), this.pick<db.WaitingOn>(["slot", "dependency", "owner", "gate", "merge"])!);
    return true;
  }

  changeWaitingOn(): boolean {
    const card = this.pickRow<CardRow>("SELECT * FROM card");
    if (card === undefined) return false;
    db.setCardWaitingOn(this.conn, card.id, this.pick(db.WAITING_ON)!, this.tick());
    return true;
  }

  // Servers, outbox, settings ------------------------------------------------------------------------------------

  changeSlots(): boolean {
    const at = this.tick();
    const slot = this.pick(db.listActiveSlots(this.conn));
    if (slot === undefined) return false;
    const busy = this.rows("SELECT 1 FROM slot_lease WHERE host_slot_id = :id AND released_at IS NULL", { id: slot.id }).length > 0;
    if (busy) {
      // An invalid change: the database must refuse it and leave everything as it was.
      assert.throws(() => db.retireSlot(this.conn, slot.id, at, this.user), /open lease/);
      return false;
    }
    const sameRole = db.listActiveSlots(this.conn).filter((s) => s.host_id === slot.host_id && s.role === slot.role);
    if (this.rand() < 0.5 && sameRole.length > 1) db.retireSlot(this.conn, slot.id, at, this.user);
    else db.addSlot(this.conn, slot.host_id, slot.role, at, this.user);
    return true;
  }

  outboxChange(): boolean {
    const at = this.tick();
    if (this.rand() < 0.3) {
      const card = this.pickRow<CardRow>("SELECT * FROM card");
      if (card === undefined) return false;
      const id = db.enqueueOutbox(this.conn, { kind: "comment", dedupe_key: `comment:${card.id}:${card.stage}`, payload: { stage: card.stage }, card_id: card.id }, at);
      return id !== null;
    }
    const row = this.pick(db.listOutboxInState(this.conn, this.pick(["sending", "unknown"] as const)!));
    if (row === undefined) return false;
    if (row.kind === "launch") return false; // launches follow their run
    const to = row.state === "sending" ? this.pick(["sent", "unknown", "failed"] as const)! : "sent";
    return db.moveOutbox(this.conn, row.id, row.state, to, to === "sent" ? { sent_at: at } : { last_error: "timeout" });
  }

  settingChange(): boolean {
    db.setSetting(this.conn, this.pick(["policy.max_attempts", "policy.max_nudges", "routing"])!, { value: this.rand() }, this.tick(), this.user);
    return true;
  }

  batchNeedsOwner(): boolean {
    const batch = this.pickRow<BatchRow>("SELECT * FROM batch WHERE state = 'running'");
    if (batch === undefined) return false;
    const at = this.tick();
    const open = db.listOpenNeedsOwnerFor(this.conn, { batch_id: batch.id });
    if (open.length > 0) return db.resolveNeedsOwner(this.conn, open[0]!.id, { resolution: "looked", resolved_by: this.user, at });
    db.transaction(this.conn, () => {
      const cause = db.recordEvent(this.conn, { at, kind: "batch.stuck", actor: "driver" });
      db.openNeedsOwner(this.conn, { batch_id: batch.id, kind: "batch_stuck", reason: "Nothing moves", cause_event_id: cause }, at);
    });
    return true;
  }

  finding(): boolean {
    const review = this.pickRow<RunRow>("SELECT * FROM run WHERE kind = 'review'");
    if (review === undefined) return false;
    db.addFinding(this.conn, { run_id: review.id, severity: this.pick(db.FINDING_SEVERITIES)!, title: "Finding", location: "src/x.ts:1" }, this.tick());
    return true;
  }
}

// Verification -------------------------------------------------------------------------------------------------

function verify(driver: Driver): void {
  const { conn, shadow } = driver;
  const rows = <T>(sql: string, params: Record<string, number> = {}) => db.all<T>(conn, sql, params);

  // Rule 7: an open run of kind work, review, fix or gate holds exactly one slot; any other run holds none open.
  const slotKinds = db.SLOT_RUN_KINDS.map((k) => `'${k}'`).join(", ");
  assert.deepEqual(
    rows(`SELECT r.id FROM run r WHERE r.state IN ('reserved', 'starting', 'running', 'unknown') AND r.kind IN (${slotKinds})
          AND (SELECT count(*) FROM slot_lease l WHERE l.run_id = r.id AND l.released_at IS NULL) <> 1`),
    [],
    "rule 7: every open slot run holds one lease",
  );
  assert.deepEqual(
    rows(`SELECT l.id FROM slot_lease l JOIN run r ON r.id = l.run_id WHERE l.released_at IS NULL
          AND (r.state IN ('succeeded', 'failed', 'cancelled') OR r.kind NOT IN (${slotKinds}))`),
    [],
    "rule 7: closed runs and runs without a slot kind hold no lease",
  );

  // Rule 19: every change of run.state wrote its transition row, in order, and nothing else did.
  const transitions = rows<{ run_id: number; from_state: RunState | null; to_state: RunState }>(
    "SELECT run_id, from_state, to_state FROM run_transition ORDER BY id",
  );
  const logged = new Map<number, [RunState | null, RunState][]>();
  for (const t of transitions) logged.set(t.run_id, [...(logged.get(t.run_id) ?? []), [t.from_state, t.to_state]]);
  const runs = rows<RunRow>("SELECT * FROM run ORDER BY id");
  assert.equal(runs.length, shadow.runStates.size, "rule 19: every run is known to the driver");
  for (const run of runs) {
    const states = shadow.runStates.get(run.id)!;
    const expected = states.map((state, i): [RunState | null, RunState] => [i === 0 ? null : states[i - 1]!, state]);
    assert.deepEqual(logged.get(run.id), expected, `rule 19: transitions of run ${run.id}`);
    assert.equal(run.state, states[states.length - 1], `rule 19: state of run ${run.id}`);
  }
  assert.equal(transitions.length, [...shadow.runStates.values()].reduce((n, s) => n + s.length, 0));

  // Rule 19 for cards, and rule 13: the stage intervals form one unbroken chain per card that ends in exactly one
  // open interval matching the card, and the card.stage events list every stage change.
  const cards = rows<CardRow>("SELECT * FROM card ORDER BY id");
  assert.equal(cards.length, shadow.cardStages.size);
  const stageEvents = new Map<number, [CardStage, CardStage][]>();
  for (const e of rows<{ card_id: number; data: string }>("SELECT card_id, data FROM event WHERE kind = 'card.stage' ORDER BY id")) {
    const data = JSON.parse(e.data) as { from: CardStage; to: CardStage };
    stageEvents.set(e.card_id, [...(stageEvents.get(e.card_id) ?? []), [data.from, data.to]]);
  }
  for (const card of cards) {
    const intervals = rows<db.StageIntervalRow>("SELECT * FROM stage_interval WHERE card_id = :id ORDER BY id", { id: card.id });
    const open = intervals.filter((i) => i.left_at === null);
    assert.equal(open.length, 1, `rule 13: card ${card.id} has one open interval`);
    assert.equal(intervals[intervals.length - 1], open[0], `card ${card.id}: the open interval is the latest`);
    assert.equal(open[0]!.stage, card.stage, `card ${card.id}: open interval matches the stage`);
    // A change of waiting_on opens a new interval within the stage; stage_since is the start of the first one.
    let first = intervals.length - 1;
    while (first > 0 && intervals[first - 1]!.stage === card.stage) first--;
    assert.equal(intervals[first]!.entered_at, card.stage_since, `card ${card.id}: stage_since matches`);
    for (let i = 1; i < intervals.length; i++) {
      assert.equal(intervals[i]!.entered_at, intervals[i - 1]!.left_at, `card ${card.id}: intervals are unbroken`);
    }
    const chain = intervals.map((i) => i.stage).filter((stage, i, all) => i === 0 || stage !== all[i - 1]);
    const stages = shadow.cardStages.get(card.id)!;
    assert.deepEqual(chain, stages, `rule 19: stage history of card ${card.id}`);
    const expectedEvents = stages.slice(1).map((stage, i): [CardStage, CardStage] => [stages[i]!, stage]);
    assert.deepEqual(stageEvents.get(card.id) ?? [], expectedEvents, `rule 19: stage events of card ${card.id}`);
  }

  // Rule 20: a started batch is done exactly when every card in it is finished or removed.
  for (const batch of rows<BatchRow>("SELECT * FROM batch ORDER BY id")) {
    const members = db.listBatchCards(conn, batch.id, true);
    const unfinished = members.filter((m) => m.state === "queued" || m.state === "active");
    if (batch.state === "done" || batch.state === "stopped") {
      assert.deepEqual(unfinished, [], `rule 20: finished batch ${batch.id} has no unfinished card`);
      assert.ok(members.length > 0, `rule 20: batch ${batch.id} had cards`);
    }
    if (batch.state === "running" || batch.state === "paused") {
      assert.ok(unfinished.length > 0, `rule 20: started batch ${batch.id} with all cards finished is not done`);
    }
  }

  // A closed run has no deadline; an open one has one (rule 3, engine.md section 4).
  assert.deepEqual(
    rows("SELECT id FROM run WHERE (state IN ('succeeded', 'failed', 'cancelled')) = (deadline_at IS NOT NULL)"),
    [],
    "closed runs have no deadline",
  );

  // Every run was started through exactly one launch row.
  assert.deepEqual(rows("SELECT id FROM run WHERE launch_key NOT IN (SELECT dedupe_key FROM outbox WHERE kind = 'launch')"), []);
  assert.deepEqual(rows("PRAGMA foreign_key_check"), []);
}

test("10,000 random valid changes keep rules 7, 13, 19 and 20", (t) => {
  const started = performance.now();
  const driver = new Driver(SEED);
  let applied = 0;
  let tries = 0;
  try {
    while (applied < STEPS) {
      assert.ok(++tries < STEPS * 20, "the driver keeps finding changes");
      if (driver.step() !== undefined) applied++;
      if (applied > 0 && applied % 2500 === 0 && driver.counts.get("verified") !== applied) {
        verify(driver);
        driver.counts.set("verified", applied);
      }
    }
    verify(driver);
  } catch (error) {
    t.diagnostic(`failed with DB_RANDOM_SEED=${SEED} after ${applied} changes`);
    throw error;
  }
  const count = (sql: string) => (driver.conn.prepare(sql).get() as { n: number }).n;
  const closed = (state: string) => count(`SELECT count(*) AS n FROM run WHERE state = '${state}'`);
  // The walk reached the interesting places.
  for (const state of ["succeeded", "failed", "cancelled"]) assert.ok(closed(state) > 20, `runs ${state}`);
  assert.ok(count("SELECT count(*) AS n FROM run_transition WHERE to_state = 'unknown'") > 5, "unknown starts");
  assert.ok(count("SELECT count(*) AS n FROM batch WHERE state = 'done'") > 3, "done batches");
  assert.ok(count("SELECT count(*) AS n FROM run WHERE attempt > 1") > 5, "retries");
  assert.ok(count("SELECT count(*) AS n FROM host_slot WHERE retired_at IS NOT NULL") > 3, "retired slots");
  assert.ok(driver.clockJumps > 50, "clock jumps");
  t.diagnostic(
    `seed ${SEED}: ${applied} changes in ${(performance.now() - started).toFixed(0)} ms; ` +
      `${count("SELECT count(*) AS n FROM run")} runs, ${count("SELECT count(*) AS n FROM run_transition")} transitions, ` +
      `${count("SELECT count(*) AS n FROM card")} cards, ${count("SELECT count(*) AS n FROM batch WHERE state = 'done'")} done batches, ` +
      `${driver.clockJumps} clock jumps`,
  );
});
