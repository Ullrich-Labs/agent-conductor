// Replays the engine world into a real in-memory database of task 3 (engine.md acceptance check 5, rule E20).
// Every list of changes is written through the data-access layer in one transaction, the way the loop of task 5
// will write it: with its log rows, the cause event of each new entry and its alert outbox row. Not a test file.

import assert from "node:assert/strict";
import * as db from "../../src/db/index.ts";
import type { Change, Id, MemberInfo } from "../../src/engine/index.ts";
import type { BatchRec, DepRec, HostRec, Mirror, SlotRec, World } from "./engine-world.ts";
import type { CardInfo } from "../../src/engine/index.ts";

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
            db.updateRun(conn, c.run_id, c.patch);
            break;
          case "run_nudge":
            db.recordNudge(conn, c.run_id, c.observation_id);
            break;
          case "card_stage":
            assert.equal(db.getCard(conn, c.card_id)?.stage, c.from, `card ${c.card_id} stage`);
            db.setCardStage(conn, c.card_id, { stage: c.to, waiting_on: c.waiting_on, at: c.at, actor: "engine", cause: c.cause });
            break;
          case "card_waiting":
            db.setCardWaitingOn(conn, c.card_id, c.waiting_on, c.at);
            break;
          case "card_hold":
            db.setCardHold(conn, c.card_id, { hold: c.hold, reason: c.reason, at: c.at, actor: "engine" });
            break;
          case "card_pr":
            db.setCardPullRequest(conn, c.card_id, { pr_number: c.pr_number, head_sha: c.head_sha });
            break;
          case "dependency_add":
            db.addDependency(conn, c.card_id, c.depends_on_card_id, c.at);
            break;
          case "finding_add":
            assert.equal(db.addFinding(conn, { run_id: c.run_id, severity: c.severity, title: c.title, location: c.location }, c.at), ids[i]);
            break;
          case "finding_fixed":
            db.markFindingFixed(conn, c.finding_id, c.fix_run_id);
            break;
          case "need_open": {
            // What the entry is about (dependency cards, run kind and latest run) rides in its cause event.
            const data = {
              kind: c.kind,
              ...(c.dependency_ids !== undefined ? { dependency_ids: c.dependency_ids } : {}),
              ...(c.run_kind !== undefined ? { run_kind: c.run_kind, last_run_id: c.last_run_id } : {}),
            };
            const cause = db.recordEvent(conn, { at: c.at, kind: "needs.open", card_id: c.card_id, actor: "engine", data });
            const subject = c.card_id !== null ? { card_id: c.card_id } : { batch_id: c.batch_id! };
            const id = db.openNeedsOwner(
              conn,
              { ...subject, kind: c.kind, reason: c.reason, recommended_action: c.options[0] ?? null, options: c.options, cause_event_id: cause },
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
    for (const batch of world.batches.values()) assert.equal(db.getBatch(conn, batch.id)?.state, batch.state, `batch ${batch.id}`);
    for (const m of world.members.values()) {
      const row = db.one<{ state: string }>(conn, "SELECT state FROM batch_card WHERE id = :id", { id: m.id });
      assert.equal(row?.state, m.state, `membership ${m.id}`);
    }
  }
}
