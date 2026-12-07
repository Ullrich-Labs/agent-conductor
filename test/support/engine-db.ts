// Replays the engine world into a real in-memory database of task 3 (engine.md acceptance check 5, rule E20).
// Every list of changes is written through the data-access layer in one transaction, the way the loop of task 5
// will write it: with its log rows, the cause event of each new entry and its alert outbox row. Not a test file.

import assert from "node:assert/strict";
import { updateCardTaskPullRequest } from "../../src/db/task-source.ts";
import * as db from "../../src/db/index.ts";
import type { BatchRunInfo, CardInfo, Change, Id, MemberInfo, NeedInfo, NeedKind, View } from "../../src/engine/index.ts";
import type { BatchRec, DepRec, HostRec, Mirror, SlotRec, World } from "./engine-world.ts";

export class DbMirror implements Mirror {
  readonly conn: db.Db;
  readonly user: Id;
  readonly at = 1_000_000;

  constructor() {
    this.conn = db.openDatabase(":memory:");
    this.user = db.insertUser(this.conn, "owner", this.at);
  }

  installationId(): string {
    return db.getInstallationId(this.conn);
  }

  addProject(id: Id): void {
    assert.equal(db.insertProject(this.conn, { name: `project-${id}`, repo: `acme/project-${id}` }, this.at), id);
  }

  addHost(host: HostRec): void {
    assert.equal(db.insertHost(this.conn, { name: host.name }, this.at, this.user), host.id);
  }

  addSlot(slot: SlotRec): void {
    assert.equal(db.addSlot(this.conn, slot.host_id, slot.role, this.at, this.user), slot.id);
  }

  addCard(card: CardInfo): void {
    const { order_key } = card;
    const id = db.insertCard(
      this.conn,
      {
        project_id: card.project_id,
        source_key: `${card.id}`,
        title: `Task ${card.id}`,
        url: `https://github.com/acme/project/issues/${card.id}`,
        order_key,
        waiting_on: card.waiting_on ?? "slot",
      },
      this.at,
      "test",
    );
    assert.equal(id, card.id);
  }

  addBatch(batch: BatchRec): void {
    const id = db.insertBatch(this.conn, { project_id: batch.project_id, name: `batch-${batch.id}`, parallel_limit: batch.parallel_limit }, this.at);
    assert.equal(id, batch.id);
  }

  addMember(member: MemberInfo): void {
    const id = db.addCardToBatch(this.conn, { batch_id: member.batch_id, card_id: member.card_id, position: member.position }, this.at);
    assert.equal(id, member.id);
  }

  addDependency(dep: DepRec): void {
    db.addDependency(this.conn, dep.card_id, dep.depends_on, this.at);
  }

  setHostEnabled(id: Id, enabled: boolean): void {
    db.setHostEnabled(this.conn, id, enabled, this.at, this.user);
  }

  write(changes: readonly Change[], ids: readonly (Id | undefined)[], now: number): void {
    const conn = this.conn;
    db.transaction(conn, () => {
      changes.forEach((c, i) => {
        switch (c.type) {
          case "run_reserve": {
            const row = db.reserveRun(
              conn,
              {
                card_id: c.card_id,
                kind: c.kind,
                deadline_at: c.deadline_at,
                parent_run_id: c.parent_run_id,
                host_id: c.host_id,
                runtime: c.runtime,
                model: c.model,
                effort: c.effort,
                base_sha: c.base_sha,
                review_pr_number: c.review_pr_number,
              },
              c.at,
            );
            assert.equal(row.id, ids[i], "run id");
            assert.equal(row.attempt, c.attempt, "attempt");
            assert.equal(row.launch_key, c.launch_key, "launch key");
            db.acquireLease(conn, c.slot_id, row.id, c.at);
            break;
          }
          case "run_state": {
            assert.equal(db.getRun(conn, c.run_id)?.state, c.from, `run ${c.run_id} state`);
            db.transitionRun(conn, c.run_id, c.to, c.at, c.cause, c.patch);
            break;
          }
          case "run_set":
            db.updateRun(conn, c.run_id, c.patch, now);
            break;
          case "run_nudge":
            db.recordNudge(conn, c.run_id, c.observation_id, now);
            break;
          case "card_stage":
            assert.equal(db.getCard(conn, c.card_id)?.stage, c.from, `card ${c.card_id} stage`);
            db.setCardStage(conn, c.card_id, { stage: c.to, waiting_on: c.waiting_on, at: c.at, actor: "engine", cause: c.cause });
            break;
          case "card_waiting":
            db.setCardWaitingOn(conn, c.card_id, c.waiting_on, c.at);
            break;
          case "card_hold":
            db.setCardHold(conn, c.card_id, { hold: c.hold, reason: c.reason, owner_held: c.owner_held, at: c.at, actor: "engine" });
            break;
          case "card_pr":
            db.setCardPullRequest(conn, c.card_id, { pr_number: c.pr_number, head_sha: c.head_sha });
            break;
          case "card_pr_observed":
            updateCardTaskPullRequest(conn, c.card_id, c.observation);
            break;
          case "card_publication":
            db.setPublication(conn, c.card_id, c.run_id, c.deadline_at);
            break;
          case "dependency_add":
            db.addDependency(conn, c.card_id, c.depends_on_card_id, c.at);
            break;
          case "dependency_waive":
            assert.ok(db.waiveDependency(conn, c.card_id, c.depends_on_card_id, c.at), `waive ${c.card_id} -> ${c.depends_on_card_id}`);
            break;
          case "finding_add":
            assert.equal(db.addFinding(conn, { run_id: c.run_id, severity: c.severity, title: c.title, location: c.location }, c.at), ids[i]);
            break;
          case "finding_fixed":
            db.markFindingFixed(conn, c.finding_id, c.fix_run_id);
            break;
          case "need_open": {
            const cause = db.recordEvent(conn, { at: c.at, kind: "needs.open", card_id: c.card_id, actor: "engine", data: { kind: c.kind } });
            const subject = c.card_id !== null ? { card_id: c.card_id } : { batch_id: c.batch_id! };
            const id = db.openNeedsOwner(
              conn,
              {
                ...subject,
                kind: c.kind,
                reason: c.reason,
                recommended_action: c.options[0] ?? null,
                options: c.options,
                cause_event_id: cause,
                run_id: c.run_id ?? null,
                dependency_ids: c.dependency_ids ?? null,
              },
              c.at,
            );
            assert.equal(id, ids[i], "entry id");
            const alertKey = db.alertDedupeKey(id);
            db.enqueueOutbox(conn, { kind: "alert", dedupe_key: alertKey, payload: { need: id }, card_id: c.card_id }, c.at);
            break;
          }
          case "need_resolve":
            assert.ok(db.resolveNeedsOwner(conn, c.need_id, { resolution: c.resolution, resolved_by: c.resolved_by, at: c.at }), `entry ${c.need_id}`);
            if (c.resolved_by !== null) {
              const need = db.getNeedsOwner(conn, c.need_id)!;
              db.recordOwnerAction(conn, { user_id: c.resolved_by, kind: "decide", card_id: need.card_id, needs_owner_id: c.need_id, at: c.at, detail: { option: c.resolution } });
            }
            break;
          case "outbox": {
            const { dedupe_key } = c;
            const runId = c.run_id ?? (c.launch_key === null ? null : db.getRunByLaunchKey(conn, c.launch_key)!.id);
            db.enqueueOutbox(conn, { kind: c.kind, dedupe_key, payload: c.payload, run_id: runId, card_id: c.card_id }, c.at);
            break;
          }
          case "batch_state":
            assert.equal(db.getBatch(conn, c.batch_id)?.state, c.from, `batch ${c.batch_id} state`);
            db.setBatchState(conn, c.batch_id, c.to, c.at);
            break;
          case "member_add":
            assert.equal(db.addCardToBatch(conn, { batch_id: c.batch_id, card_id: c.card_id, position: c.position }, c.at), ids[i]);
            break;
          case "member_state":
            db.setBatchCardState(conn, c.member_id, c.to);
            break;
        }
      });
    });
    void now;
  }

  /** The database holds what the world holds (runs, leases, cards, entries, batches), and the log agrees. */
  compare(world: World): void {
    const conn = this.conn;
    for (const run of world.runs.values()) {
      const row = db.getRun(conn, run.id)!;
      assert.deepEqual(
        [row.state, row.deadline_at, row.cancel_requested_at, row.nudges, row.external_ref, row.error_class, db.getOpenLease(conn, run.id)?.host_slot_id ?? null],
        [run.state, run.deadline_at, run.cancel_requested_at, run.nudges, run.external_ref, run.error_class, run.slot_id],
        `run ${run.id}`,
      );
      const history = db.listRunHistory(conn, run.id);
      assert.equal(history[0]?.to_state, "reserved");
      assert.equal(history.at(-1)?.to_state, run.state, `run ${run.id} log`);
    }
    for (const card of world.cards.values()) {
      const row = db.getCard(conn, card.id)!;
      assert.deepEqual(
        [row.stage, row.hold, row.hold_reason, row.pr_number, row.head_sha, db.getOpenStageInterval(conn, card.id)?.waiting_on],
        [card.stage, card.hold, card.hold_reason, card.pr_number, card.head_sha, card.waiting_on],
        `card ${card.id}`,
      );
    }
    for (const need of world.needs.values()) {
      const row = db.getNeedsOwner(conn, need.id)!;
      assert.deepEqual([row.kind, row.resolution], [need.kind, need.resolution], `entry ${need.id}`);
    }
    // The engine's inputs come from tables alone (data-model.md: the log is a record, not a source).
    for (const card of world.cards.values()) {
      assert.deepEqual(engineInputs(cardViewFromDb(conn, card.id)), engineInputs(world.cardView(card.id)), `view of card ${card.id}`);
    }
    for (const batch of world.batches.values()) assert.equal(db.getBatch(conn, batch.id)?.state, batch.state, `batch ${batch.id}`);
    for (const m of world.members.values()) {
      const row = db.one<{ state: string }>(conn, "SELECT state FROM batch_card WHERE id = :id", { id: m.id });
      assert.equal(row?.state, m.state, `membership ${m.id}`);
    }
  }
}

/**
 * A card's engine view built from the tables of task 3 only (no event or run_transition row): what the loop of
 * task 5 loads before it calls `apply` or `want`. Observation ids come from run_observation (rule 23), waived
 * dependencies from card_dependency.waived_at (rule 21), the run of an entry from needs_owner.run_id (rule 22).
 */
export function cardViewFromDb(conn: db.Db, cardId: Id): View {
  const row = db.getCard(conn, cardId)!;
  const { order_key } = row;
  const card: CardInfo = {
    id: row.id,
    project_id: row.project_id,
    stage: row.stage,
    hold: row.hold,
    hold_reason: row.hold_reason,
    pr_number: row.pr_number,
    head_sha: row.head_sha,
    task_pull_request: row.task_pull_request,
    publication_run_id: row.publication_run_id,
    publication_deadline_at: row.publication_deadline_at,
    owner_held: row.owner_held,
    order_key,
    waiting_on: db.getOpenStageInterval(conn, cardId)?.waiting_on ?? null,
  };
  const runs = db.listCardRuns(conn, cardId).map((r) => {
    const { launch_key } = r;
    return {
      id: r.id,
      card_id: r.card_id,
      kind: r.kind,
      attempt: r.attempt,
      parent_run_id: r.parent_run_id,
      host_id: r.host_id,
      slot_id: db.getOpenLease(conn, r.id)?.host_slot_id ?? null,
      launch_key,
      external_ref: r.external_ref,
      state: r.state,
      base_sha: r.base_sha,
      head_sha: r.head_sha,
      deadline_at: r.deadline_at,
      cancel_requested_at: r.cancel_requested_at,
      nudges: r.nudges,
      last_observation_id: r.last_observation_id,
      observation_ids: db.listRunObservations(conn, r.id),
      result: r.result === null ? null : JSON.parse(r.result),
      error_class: r.error_class,
    };
  });
  const findings = runs.flatMap((r) => db.listFindings(conn, r.id)).map((f) => ({
    id: f.id,
    run_id: f.run_id,
    severity: f.severity,
    title: f.title,
    location: f.location,
    fixed_by_run_id: f.fixed_by_run_id,
  }));
  const needOf = (n: db.NeedsOwnerRow): NeedInfo => ({
    id: n.id,
    card_id: n.card_id,
    batch_id: n.batch_id,
    kind: n.kind as NeedKind,
    options: n.options === null ? [] : (JSON.parse(n.options) as string[]),
    resolved_at: n.resolved_at,
    resolution: n.resolution,
    run_id: n.run_id,
    dependency_ids: n.dependency_ids === null ? null : (JSON.parse(n.dependency_ids) as number[]),
  });
  const member = db.getOpenMembership(conn, cardId);
  const membership: MemberInfo | null =
    member === undefined ? null : { id: member.id, batch_id: member.batch_id, card_id: member.card_id, position: member.position, state: member.state };
  let batch: View["batch"] = null;
  if (membership !== null) {
    const b = db.getBatch(conn, membership.batch_id)!;
    const members = db.listBatchCards(conn, b.id).map((m) => ({ id: m.id, batch_id: m.batch_id, card_id: m.card_id, position: m.position, state: m.state }));
    const unfinished = new Set(members.filter((m) => m.state === "queued" || m.state === "active").map((m) => m.card_id));
    const open_runs: BatchRunInfo[] = db.listOpenRuns(conn).filter((r) => unfinished.has(r.card_id)).map((r) => {
      const { launch_key } = r;
      return { id: r.id, card_id: r.card_id, kind: r.kind, state: r.state, launch_key, deadline_at: r.deadline_at, cancel_requested_at: r.cancel_requested_at };
    });
    batch = {
      id: b.id,
      project_id: b.project_id,
      state: b.state,
      parallel_limit: b.parallel_limit,
      members,
      open_runs,
      needs: db.listNeedsOwnerFor(conn, { batch_id: b.id }).map(needOf),
    };
  }
  return {
    card,
    runs,
    findings,
    needs: db.listNeedsOwnerFor(conn, { card_id: cardId }).map(needOf),
    dependencies: db.listDependencies(conn, cardId).map((d) => ({
      card_id: d.depends_on_card_id,
      stage: d.stage,
      waived: d.waived_at !== null,
    })),
    membership,
    batch,
  };
}

/** The parts of a view the three table-backed inputs feed: observations, waivers, entries with their run. */
export function engineInputs(view: View): unknown {
  return {
    runs: [...view.runs].sort((a, b) => a.id - b.id).map((r) => [r.id, r.last_observation_id, [...(r.observation_ids ?? [])].sort()]),
    needs: [...view.needs].sort((a, b) => a.id - b.id).map((n) => [n.id, n.kind, n.resolution, n.run_id ?? null, n.dependency_ids ?? null]),
    dependencies: [...view.dependencies].sort((a, b) => a.card_id - b.card_id).map((d) => [d.card_id, d.stage, d.waived === true]),
  };
}
