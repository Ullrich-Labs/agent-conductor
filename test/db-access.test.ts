// The data-access layer: what each writer stores, the clock rules, and acceptance check 4.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { types } from "node:util";
import * as db from "../src/db/index.ts";
import { memoryDb } from "./support/db.ts";

const SHA = "a".repeat(40);

function setup() {
  const conn = memoryDb();
  const user = db.insertUser(conn, "owner", 0);
  const project = db.insertProject(conn, { name: "one", repo: "acme/one" }, 0);
  const card = db.insertCard(conn, { project_id: project, source_key: "1", title: "First", url: "https://github.com/acme/one/issues/1" }, 10, "test");
  const host = db.insertHost(conn, { name: "host-a" }, 0, user);
  const worker = db.addSlot(conn, host, "worker", 0, user);
  const reviewer = db.addSlot(conn, host, "reviewer", 0, user);
  return { conn, user, project, card, host, worker, reviewer };
}

test("a new card starts in up_next with one open stage interval and a created event", () => {
  const { conn, card } = setup();
  const row = db.getCard(conn, card)!;
  assert.equal(row.stage, "up_next");
  assert.equal(row.stage_since, 10);
  assert.equal(row.hold, "none");
  const open = db.getOpenStageInterval(conn, card)!;
  assert.equal(open.stage, "up_next");
  assert.equal(open.entered_at, 10);
  assert.deepEqual(db.listCardHistory(conn, card).map((e) => e.kind), ["card.created"]);
});

test("a stage change replaces the interval, stamps the card and never stores a negative duration", () => {
  const { conn, card } = setup();
  db.setCardStage(conn, card, { stage: "working", waiting_on: "agent", at: 20, actor: "engine" });
  // The clock jumps back: the interval closes with duration 0 instead of a negative one.
  db.setCardStage(conn, card, { stage: "review", waiting_on: "slot", at: 15, actor: "engine", cause: "pr" });
  const intervals = db.listStageIntervals(conn, card).map((i) => [i.stage, i.entered_at, i.left_at]);
  assert.deepEqual(intervals, [["up_next", 10, 20], ["working", 20, 20], ["review", 20, null]]);
  assert.equal(db.getCard(conn, card)!.stage_since, 20);
  assert.throws(() => db.setCardStage(conn, card, { stage: "review", waiting_on: "slot", at: 30, actor: "engine" }), /already/);
  assert.equal(db.setCardWaitingOn(conn, card, "slot", 31), false);
  assert.equal(db.setCardWaitingOn(conn, card, "agent", 32), true);
  assert.deepEqual(db.getOpenStageInterval(conn, card)!.waiting_on, "agent");
  db.setCardStage(conn, card, { stage: "done", waiting_on: "nothing", at: 40, actor: "engine" });
  assert.equal(db.getCard(conn, card)!.closed_at, 40);
  const events = db.listCardHistory(conn, card).filter((e) => e.kind === "card.stage").map((e) => JSON.parse(e.data!));
  assert.deepEqual(events.map((e) => [e.from, e.to]), [["up_next", "working"], ["working", "review"], ["review", "done"]]);
});

test("holds, pull requests and dependencies", () => {
  const { conn, project, card } = setup();
  db.setCardHold(conn, card, { hold: "owner", reason: "needs you", at: 11, actor: "engine" });
  assert.equal(db.getCard(conn, card)!.hold_reason, "needs you");
  db.setCardHold(conn, card, { hold: "none", reason: "ignored", at: 12, actor: "engine" });
  assert.equal(db.getCard(conn, card)!.hold_reason, null);
  db.setCardPullRequest(conn, card, { pr_number: 5, head_sha: SHA });
  assert.equal(db.findCardByPullRequest(conn, project, 5)!.id, card);
  assert.equal(db.findCardBySource(conn, project, "1")!.id, card);
  const other = db.insertCard(conn, { project_id: project, source_key: "2", title: "Second", url: "u" }, 13, "test");
  db.addDependency(conn, other, card, 14);
  assert.deepEqual(db.listDependencies(conn, other).map((d) => ({ ...d })), [{ depends_on_card_id: card, stage: "up_next", waived_at: null, closed_at: null }]);
  assert.throws(() => db.addDependency(conn, other, card, 15), /UNIQUE/);
});

test("runs: attempts, launch keys, transitions and lease release on close", () => {
  const { conn, card, host, worker } = setup();
  const installation = db.getInstallationId(conn);
  const first = db.transaction(conn, () => {
    const run = db.reserveRun(conn, { card_id: card, kind: "work", deadline_at: 100, host_id: host }, 20);
    db.acquireLease(conn, worker, run.id, 20);
    const launch = run.launch_key;
    db.enqueueOutbox(conn, { kind: "launch", dedupe_key: launch, payload: { run: run.id }, run_id: run.id }, 20);
    return run;
  });
  assert.equal(first.attempt, 1);
  assert.equal(first.launch_key, db.launchKey(installation, card, "work", 1));
  assert.equal(db.getRunByLaunchKey(conn, first.launch_key)!.id, first.id);
  assert.equal(db.getOpenRun(conn, card)!.id, first.id);
  assert.deepEqual(db.listFreeSlots(conn, "worker"), []);

  db.transitionRun(conn, first.id, "starting", 21, "sending", { deadline_at: 200 });
  db.transitionRun(conn, first.id, "running", 22, "confirmed", { external_ref: "thread-1" });
  db.updateRun(conn, first.id, { tokens_in: 10 });
  db.recordNudge(conn, first.id, "obs-1", 1);
  // The clock jumps back on close: the end time is raised to the start.
  const closed = db.transitionRun(conn, first.id, "failed", 5, "errored", { error_class: "transient" });
  assert.deepEqual(
    [closed.state, closed.started_at, closed.ended_at, closed.deadline_at, closed.external_ref, closed.tokens_in, closed.nudges],
    ["failed", 21, 21, null, "thread-1", 10, 1],
  );
  assert.equal(db.getOpenLease(conn, first.id), undefined);
  assert.equal(db.listFreeSlots(conn, "worker").length, 1);
  assert.throws(() => db.transitionRun(conn, first.id, "running", 30, "late"), /closed run/);
  assert.throws(() => db.transitionRun(conn, first.id, "failed", 30, "again"), /already/);
  assert.deepEqual(
    db.listRunHistory(conn, first.id).map((r) => [r.from_state, r.to_state]),
    [[null, "reserved"], ["reserved", "starting"], ["starting", "running"], ["running", "failed"]],
  );

  // A retry is a new row with the next attempt and a new key.
  const retry = db.reserveRun(conn, { card_id: card, kind: "work", deadline_at: 300 }, 31);
  assert.equal(retry.attempt, 2);
  assert.notEqual(retry.launch_key, first.launch_key);
  assert.throws(() => db.reserveRun(conn, { card_id: card, kind: "review", deadline_at: 300 }, 32), /UNIQUE/);
  const done = db.transitionRun(conn, retry.id, "succeeded", 33, "reported", { result: { pr: 5, summary: "ok" }, cost: 0.5 });
  assert.deepEqual(JSON.parse(done.result!), { pr: 5, summary: "ok" });
  assert.equal(done.started_at, null); // reserved runs never started
  assert.deepEqual(db.listCardRuns(conn, card).map((r) => r.id), [first.id, retry.id]);

  const review = db.reserveRun(conn, { card_id: card, kind: "review", deadline_at: 50 }, 34);
  assert.deepEqual(db.listOverdueRuns(conn, 49), []);
  assert.deepEqual(db.listOverdueRuns(conn, 50).map((r) => r.id), [review.id]);
  const finding = db.addFinding(conn, { run_id: review.id, severity: "major", title: "Missing test" }, 35);
  db.markFindingFixed(conn, finding, retry.id);
  assert.equal(db.listFindings(conn, review.id)[0]!.fixed_by_run_id, retry.id);
});

test("slots: retire, capacity and leases", () => {
  const { conn, user, card, host, worker } = setup();
  const second = db.addSlot(conn, host, "worker", 1, user);
  assert.equal(db.getSlot(conn, second)!.slot_no, 2);
  const run = db.reserveRun(conn, { card_id: card, kind: "work", deadline_at: 100 }, 2);
  db.acquireLease(conn, worker, run.id, 2);
  assert.throws(() => db.retireSlot(conn, worker, 3, user), /open lease/);
  db.retireSlot(conn, second, 3, user);
  assert.throws(() => db.acquireLease(conn, second, run.id, 4), /retired|UNIQUE/);
  assert.equal(db.listActiveSlots(conn).filter((s) => s.role === "worker").length, 1);
  assert.equal(db.listOpenLeases(conn).length, 1);
  assert.equal(db.releaseLease(conn, run.id, 1), true);
  assert.equal(db.releaseLease(conn, run.id, 5), false);
  db.setHostEnabled(conn, host, false, 6, user);
  assert.deepEqual(db.listFreeSlots(conn, "worker"), []);
  db.setHostState(conn, host, "online");
  assert.equal(db.getHost(conn, host)!.state, "online");
  assert.deepEqual(
    db.listAudit(conn).map((a) => a.action).reverse(),
    ["project.create", "host.create", "slot.add", "slot.add", "slot.add", "slot.retire", "host.enabled"],
  );
});

test("outbox: once per dedupe key, and a guarded move between states", () => {
  const { conn, card } = setup();
  const id = db.enqueueOutbox(conn, { kind: "comment", dedupe_key: "comment:1", payload: { text: "hi" }, card_id: card }, 1)!;
  assert.equal(db.enqueueOutbox(conn, { kind: "comment", dedupe_key: "comment:1", payload: {} }, 2), null);
  assert.deepEqual(db.listDueOutbox(conn, 1).map((r) => r.id), [id]);
  assert.equal(db.moveOutbox(conn, id, "pending", "sending", { attempts: 1 }), true);
  assert.equal(db.moveOutbox(conn, id, "pending", "sending"), false);
  assert.deepEqual(db.listOutboxInState(conn, "sending").map((r) => r.id), [id]);
  assert.throws(() => db.moveOutbox(conn, id, "sending", "sent"), /CHECK/);
  assert.equal(db.moveOutbox(conn, id, "sending", "sent", { sent_at: 3 }), true);
  const row = db.getOutboxByKey(conn, "comment:1")!;
  assert.deepEqual([row.state, row.attempts, row.sent_at, JSON.parse(row.payload)], ["sent", 1, 3, { text: "hi" }]);
  const alert = db.alertDedupeKey(7);
  const later = db.enqueueOutbox(conn, { kind: "alert", dedupe_key: alert, payload: {}, next_attempt_at: 50 }, 4)!;
  assert.deepEqual(db.listDueOutbox(conn, 49), []);
  assert.deepEqual(db.listDueOutbox(conn, 50).map((r) => r.id), [later]);
  assert.equal(db.getOutbox(conn, later)!.dedupe_key, "alert:needs_owner:7");
});

test("needs you entries and owner actions", () => {
  const { conn, user, card, project } = setup();
  const cause = db.recordEvent(conn, { at: 5, kind: "run.failed", card_id: card, actor: "engine" });
  const entry = db.openNeedsOwner(conn, { card_id: card, kind: "run_failed", reason: "Agent ended with an error", options: ["retry", "drop"], cause_event_id: cause }, 5);
  assert.throws(() => db.openNeedsOwner(conn, { card_id: card, kind: "other", reason: "x", cause_event_id: cause }, 5), /UNIQUE/);
  assert.deepEqual(db.listOpenNeedsOwner(conn).map((n) => n.id), [entry]);
  assert.deepEqual(db.listOpenNeedsOwnerFor(conn, { card_id: card }).map((n) => n.id), [entry]);
  assert.equal(db.resolveNeedsOwner(conn, entry, { resolution: "retry", resolved_by: user, at: 2 }), true);
  assert.equal(db.resolveNeedsOwner(conn, entry, { resolution: "drop", resolved_by: user, at: 9 }), false);
  const resolved = db.getNeedsOwner(conn, entry)!;
  assert.deepEqual([resolved.resolved_at, resolved.resolution, JSON.parse(resolved.options!)], [5, "retry", ["retry", "drop"]]);
  const batch = db.insertBatch(conn, { project_id: project, name: "b" }, 6);
  const stuck = db.recordEvent(conn, { at: 6, kind: "batch.stuck", actor: "engine" });
  const batchEntry = db.openNeedsOwner(conn, { batch_id: batch, kind: "batch_stuck", reason: "Nothing moves", cause_event_id: stuck }, 6);
  assert.deepEqual(db.listOpenNeedsOwnerFor(conn, { batch_id: batch }).map((n) => n.id), [batchEntry]);
  db.recordOwnerAction(conn, { user_id: user, kind: "decide", card_id: card, needs_owner_id: entry, at: 7, detail: { seconds: 30 } });
  assert.equal(db.listOwnerActions(conn, card).length, 1);
});

test("batches: membership, positions, stamps and the project rule", () => {
  const { conn, project, card } = setup();
  const other = db.insertProject(conn, { name: "two", repo: "acme/two" }, 0);
  const foreign = db.insertCard(conn, { project_id: other, source_key: "1", title: "x", url: "u" }, 0, "test");
  const second = db.insertCard(conn, { project_id: project, source_key: "2", title: "y", url: "u" }, 0, "test");
  const batch = db.insertBatch(conn, { project_id: project, name: "b", parallel_limit: 2 }, 1);
  const a = db.addCardToBatch(conn, { batch_id: batch, card_id: card }, 2);
  const b = db.addCardToBatch(conn, { batch_id: batch, card_id: second }, 2);
  assert.deepEqual(db.listBatchCards(conn, batch).map((m) => [m.card_id, m.position]), [[card, 0], [second, 1]]);
  assert.throws(() => db.addCardToBatch(conn, { batch_id: batch, card_id: foreign }, 3), /FOREIGN KEY/);
  assert.equal(db.getOpenMembership(conn, card)!.id, a);
  db.setBatchState(conn, batch, "running", 5);
  db.setBatchState(conn, batch, "paused", 6);
  db.setBatchState(conn, batch, "running", 7);
  assert.deepEqual([db.getBatch(conn, batch)!.started_at, db.getBatch(conn, batch)!.finished_at], [5, null]);
  db.setBatchCardState(conn, a, "finished");
  db.setBatchCardState(conn, b, "removed");
  assert.equal(db.listBatchCards(conn, batch).length, 1);
  assert.equal(db.listBatchCards(conn, batch, true).length, 2);
  db.setBatchState(conn, batch, "done", 4); // clock went back: finished_at is raised to started_at
  assert.deepEqual([db.getBatch(conn, batch)!.state, db.getBatch(conn, batch)!.finished_at], ["done", 5]);
  assert.throws(() => db.addCardToBatch(conn, { batch_id: batch, card_id: second }, 8), /finished/);
  db.setBatchParallelLimit(conn, batch, 3);
  assert.equal(db.listBatches(conn, project)[0]!.parallel_limit, 3);
  assert.equal(db.listProjects(conn).length, 2);
  db.setProjectEnabled(conn, other, false);
  assert.equal(db.getProject(conn, other)!.enabled, 0);
  assert.deepEqual(db.listProjectCards(conn, project, "up_next").map((c) => c.id), [card, second]);
  assert.equal(db.listCardsInStage(conn, "up_next").length, 3);
});

test("settings are audited, the installation id is fixed, and secrets never reach a UI listing", () => {
  const { conn, user } = setup();
  db.setSetting(conn, "policy.max_attempts", 2, 1, user);
  db.setSetting(conn, "policy.max_attempts", 3, 2, user);
  assert.equal(db.getSettingValue<number>(conn, "policy.max_attempts"), 3);
  assert.equal(db.getSetting(conn, "policy.max_attempts")!.updated_at, 2);
  assert.throws(() => db.setSetting(conn, db.INSTALLATION_ID_SETTING, "other", 3, user), /fixed/);
  assert.ok(db.listSettings(conn).some((s) => s.key === db.INSTALLATION_ID_SETTING));
  db.putSecret(conn, { name: "github", ciphertext: new Uint8Array([1, 2, 3]), nonce: new Uint8Array([9]), key_version: 1 }, 4, user);
  db.putSecret(conn, { name: "github", ciphertext: new Uint8Array([4, 5]), nonce: new Uint8Array([8]), key_version: 2 }, 5, user);
  const listed = db.listSecrets(conn);
  assert.deepEqual(Object.keys(listed[0]!).sort(), ["created_at", "id", "key_version", "name", "updated_at", "updated_by"]);
  assert.deepEqual([...db.readSecretForUse(conn, "github")!.ciphertext], [4, 5]);
  const audit = db.listAudit(conn).filter((a) => a.action.startsWith("se"));
  assert.deepEqual(audit.map((a) => a.action), ["secret.set", "secret.set", "setting.set", "setting.set"]);
  assert.ok(audit.every((a) => !String(a.detail).includes("[4,5]") && !String(a.detail).includes("ciphertext")));
  assert.equal(db.getUser(conn, user)!.name, "owner");
});

test("nested transactions roll back the inner part only", () => {
  const { conn, card } = setup();
  db.transaction(conn, () => {
    db.recordEvent(conn, { at: 1, kind: "outer", card_id: card, actor: "test" });
    assert.throws(() =>
      db.transaction(conn, () => {
        db.recordEvent(conn, { at: 1, kind: "inner", card_id: card, actor: "test" });
        throw new Error("inner fails");
      }),
    );
  });
  assert.deepEqual(db.listCardHistory(conn, card).map((e) => e.kind), ["card.created", "outer"]);
  assert.throws(
    () =>
      db.transaction(conn, () => {
        db.setCardStage(conn, card, { stage: "working", waiting_on: "agent", at: 2, actor: "t" });
        db.addDependency(conn, card, card, 2);
      }),
    /CHECK/,
  );
  assert.equal(db.getCard(conn, card)!.stage, "up_next");
  assert.equal(conn.isTransaction, false);
});

test("a transaction refuses an async callback and rolls back, also when nested", async () => {
  const { conn, card } = setup();
  const kinds = () => db.listCardHistory(conn, card).map((e) => e.kind);
  const asyncWrite = async (kind: string) => {
    db.recordEvent(conn, { at: 1, kind, card_id: card, actor: "test" });
    await null;
    throw new Error("rejected later");
  };
  // @ts-expect-error: the callback must be synchronous
  assert.throws(() => db.transaction(conn, () => asyncWrite("outer-async")), /must be synchronous/);
  assert.equal(conn.isTransaction, false);
  db.transaction(conn, () => {
    db.recordEvent(conn, { at: 1, kind: "outer", card_id: card, actor: "test" });
    // @ts-expect-error: the callback must be synchronous
    assert.throws(() => db.transaction(conn, () => asyncWrite("inner-async")), /must be synchronous/);
    // A thenable that is not a promise counts as well.
    const thenable = { then: () => undefined };
    assert.throws(() => db.transaction(conn, () => thenable as never), /must be synchronous/);
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(kinds(), ["card.created", "outer"]);
  assert.equal(conn.isTransaction, false);
});

test("code that runs on after its transaction ended cannot write: not after an await, not in a timer", async () => {
  const { conn, card } = setup();
  const kinds = () => db.listCardHistory(conn, card).map((e) => e.kind);
  const refused: string[] = [];
  const attempt = (kind: string, write: () => unknown) => {
    try {
      write();
    } catch (error) {
      refused.push(`${kind}: ${(error as Error).message}`);
    }
  };
  let finished!: () => void;
  const done = new Promise<void>((resolve) => (finished = resolve));
  const asyncCallback = async (kind: string) => {
    await null;
    attempt(kind, () => db.recordEvent(conn, { at: 2, kind, card_id: card, actor: "test" }));
    attempt(`${kind}-raw`, () => conn.exec(`INSERT INTO event (at, kind, actor) VALUES (2, '${kind}-raw', 'test')`));
    attempt(`${kind}-tx`, () => db.transaction(conn, () => db.recordEvent(conn, { at: 2, kind: `${kind}-tx`, card_id: card, actor: "test" })));
  };
  // @ts-expect-error: the callback must be synchronous
  assert.throws(() => db.transaction(conn, () => asyncCallback("after-await")), /must be synchronous/);
  db.transaction(conn, () => {
    db.recordEvent(conn, { at: 1, kind: "outer", card_id: card, actor: "test" });
    // @ts-expect-error: the callback must be synchronous
    assert.throws(() => db.transaction(conn, () => asyncCallback("nested-after-await")), /must be synchronous/);
    // A statement prepared inside the transaction and used later from a timer is refused too.
    const insertLater = conn.prepare("INSERT INTO event (at, kind, actor) VALUES (3, 'timer', 'test')");
    setTimeout(() => {
      attempt("timer", () => insertLater.run());
      attempt("timer-iterate", () => [...conn.prepare("SELECT id FROM event").iterate()]);
      finished();
    }, 5);
  });
  await done;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(kinds(), ["card.created", "outer"]);
  assert.deepEqual(conn.prepare("SELECT kind FROM event ORDER BY id").all().map((e) => e.kind), ["card.created", "outer"]);
  assert.deepEqual(
    refused.map((r) => r.split(":")[0]),
    ["after-await", "after-await-raw", "after-await-tx", "nested-after-await", "nested-after-await-raw", "nested-after-await-tx", "timer", "timer-iterate"],
  );
  assert.ok(refused.every((r) => r.includes("after its transaction ended")));
  // Code outside any transaction scope keeps working after all this.
  db.recordEvent(conn, { at: 4, kind: "later", card_id: card, actor: "test" });
  assert.equal(conn.isTransaction, false);
});

test("a thenable returned by a transaction callback is never called", async () => {
  const { conn, card } = setup();
  let called = false;
  const thenable = {
    then(_resolve: unknown, reject: (error: Error) => void) {
      called = true;
      db.recordEvent(conn, { at: 9, kind: "from-then", card_id: card, actor: "test" });
      reject(new Error("rejected"));
    },
  };
  assert.throws(() => db.transaction(conn, () => thenable as never), /must be synchronous/);
  db.transaction(conn, () => {
    assert.throws(() => db.transaction(conn, () => thenable as never), /must be synchronous/);
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(called, false);
  assert.deepEqual(db.listCardHistory(conn, card).map((e) => e.kind), ["card.created"]);
});

test("a timer started inside a transaction cannot close the connection or use its other methods", async () => {
  const { conn } = setup();
  const refused: string[] = [];
  let finished!: () => void;
  const done = new Promise<void>((resolve) => (finished = resolve));
  db.transaction(conn, () => {
    setTimeout(() => {
      const calls: [string, () => unknown][] = [
        ["close", () => conn.close()],
        ["exec", () => conn.exec("SELECT 1")],
        ["prepare", () => conn.prepare("SELECT 1")],
        ["function", () => conn.function("later", () => 1)],
        ["location", () => conn.location()],
        ["createSession", () => conn.createSession()],
      ];
      for (const [name, call] of calls) {
        try {
          call();
        } catch (error) {
          if ((error as Error).message.includes("after its transaction ended")) refused.push(name);
        }
      }
      finished();
    }, 5);
  });
  await done;
  assert.deepEqual(refused, ["close", "exec", "prepare", "function", "location", "createSession"]);
  assert.equal(conn.isOpen, true);
  assert.equal(db.listProjects(conn).length, 1);
});

test("binary results such as a changeset are returned as they are", () => {
  const source = memoryDb();
  const target = memoryDb();
  const session = source.createSession({ table: "project" });
  db.insertProject(source, { name: "one", repo: "acme/one" }, 1);
  const changeset = session.changeset();
  assert.ok(changeset instanceof Uint8Array);
  assert.equal(types.isProxy(changeset), false);
  assert.equal(types.isProxy(session), true); // the session itself can run SQL, so it is guarded
  assert.equal(target.applyChangeset(changeset), true);
  assert.deepEqual(db.listProjects(target).map((p) => p.repo), ["acme/one"]);
});

test("acceptance check 4: only the two history lists read event or run_transition", () => {
  const root = join(import.meta.dirname, "..", "src", "db");
  const readers: string[] = [];
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.startsWith("migrations"));
  for (const file of files) {
    const text = readFileSync(join(root, file), "utf8");
    for (const match of text.matchAll(/\b(?:FROM|JOIN)\s+(event|run_transition)\b/gi)) {
      readers.push(`${relative(root, join(root, file))}:${match[1]}`);
    }
  }
  assert.deepEqual(readers.sort(), ["log.ts:event", "log.ts:run_transition"]);
});

test("observations, waivers and entry runs are stored where the engine view reads them", () => {
  const conn = db.openDatabase(":memory:");
  const project = db.insertProject(conn, { name: "P", repo: "acme/p" }, 1);
  const card = db.insertCard(conn, { project_id: project, source_key: "1", title: "One", url: "u" }, 1, "test");
  const other = db.insertCard(conn, { project_id: project, source_key: "2", title: "Two", url: "u" }, 1, "test");
  const first = db.reserveRun(conn, { card_id: card, kind: "work", deadline_at: 100 }, 2);
  db.transitionRun(conn, first.id, "starting", 3, "test");
  db.transitionRun(conn, first.id, "running", 4, "test", { last_observation_id: "obs-a" });
  db.updateRun(conn, first.id, { last_observation_id: "obs-b" }, 5);
  db.recordNudge(conn, first.id, "obs-c", 6);
  db.updateRun(conn, first.id, { last_observation_id: "obs-a" });
  assert.deepEqual(db.listRunObservations(conn, first.id), ["obs-a", "obs-b", "obs-c"], "each once, oldest first");
  db.addDependency(conn, card, other, 7);
  assert.equal(db.waiveDependency(conn, card, other, 8), true);
  assert.equal(db.waiveDependency(conn, card, other, 9), false, "already waived");
  assert.equal(db.listDependencies(conn, card)[0]!.waived_at, 8);
  const cause = db.recordEvent(conn, { at: 10, kind: "test", card_id: card, actor: "test" });
  const need = db.openNeedsOwner(conn, { card_id: card, kind: "run_failed", reason: "r", cause_event_id: cause, run_id: first.id }, 10);
  assert.deepEqual(db.listNeedsOwnerFor(conn, { card_id: card }).map((n) => [n.id, n.run_id]), [[need, first.id]]);
  conn.close();
});
