// Row guards: no row is deleted and no REPLACE slips past a rule (fix round 1, finding A), memberships never move
// (finding E), and one mutation-style case for each smaller constraint (finding H). Every case fails if the
// constraint or trigger it names is removed.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openDatabase, type Db } from "../src/db/index.ts";
import { rawFixture } from "./support/db.ts";

const GUARD = /never deleted or replaced/;

function refuses(db: Db, sql: string, error: RegExp): void {
  assert.throws(() => db.exec(sql), error, sql);
}

/** rawFixture plus rows 1 and 2 in each table that can hold multiple rows. */
function twoRowsEach(db: Db = rawFixture()): Db {
  db.exec(`
    INSERT INTO user (id, name, created_at) VALUES (2, 'second', 0);
    INSERT INTO host (id, name, created_at) VALUES (2, 'host-b', 0);
    INSERT INTO run (id, card_id, kind, attempt, launch_key, state, ended_at, created_at)
      VALUES (2, 2, 'work', 1, 'key-2', 'failed', 1, 0);
    INSERT INTO slot_lease (id, host_slot_id, run_id, acquired_at, released_at) VALUES (2, 2, 2, 0, 1);
    INSERT INTO batch (id, project_id, name, state, started_at, created_at) VALUES (8, 2, 'forecast batch', 'running', 0, 0);
    INSERT INTO batch_forecast (id, batch_id, issued_at, sample_size) VALUES (1, 1, 0, 0), (2, 8, 0, 0);
    INSERT INTO card_dependency (id, card_id, depends_on_card_id, created_at) VALUES (1, 1, 2, 0), (2, 2, 1, 0);
    INSERT INTO batch_card (id, batch_id, card_id, project_id, position, created_at) VALUES (1, 1, 1, 1, 0, 0), (2, 1, 2, 1, 1, 0);
    INSERT INTO run_transition (id, run_id, from_state, to_state, at, cause) VALUES (1, 1, NULL, 'reserved', 0, 'x'), (2, 2, NULL, 'reserved', 0, 'x');
    INSERT INTO review_finding (id, run_id, severity, title, created_at) VALUES (1, 1, 'minor', 'a', 0), (2, 2, 'major', 'b', 0);
    INSERT INTO event (id, at, kind, actor) VALUES (2, 0, 'test', 'test');
    INSERT INTO outbox (id, kind, dedupe_key, payload, created_at) VALUES (1, 'launch', 'key-1', '{}', 0), (2, 'launch', 'key-2', '{}', 0);
    INSERT INTO needs_owner (id, card_id, batch_id, kind, reason, cause_event_id, opened_at, created_at)
      VALUES (1, 1, NULL, 'run_failed', 'r', 1, 0, 0), (2, NULL, 1, 'batch_stuck', 'r', 2, 0, 0);
    INSERT INTO owner_action (id, user_id, kind, at) VALUES (1, 1, 'look', 0), (2, 2, 'look', 0);
    INSERT INTO setting (id, key, value, updated_at, created_at) VALUES (2, 'policy', '{}', 0, 0);
    INSERT INTO secret (id, name, ciphertext, nonce, key_version, updated_at, created_at)
      VALUES (1, 'a', x'01', x'01', 1, 0, 0), (2, 'b', x'02', x'02', 1, 0, 0);
    INSERT INTO audit (id, at, action, target) VALUES (1, 0, 'x', 'y'), (2, 0, 'x', 'z');
    INSERT INTO run_observation (id, run_id, observation_id, created_at) VALUES (1, 1, 'obs-1', 0), (2, 2, 'obs-2', 0);
    INSERT INTO wait_deadline (id, key, deadline_at, cause, repeat_ms)
      VALUES (1, 'poll:source:1:all', 50, 'Task sync', 30), (2, 'schedule:card:2', 50, 'Missing head', 30);
    INSERT INTO queue_public_correlation (id, repository_id, operation, intent_digest, public_id)
      VALUES (1, 1, 'enqueue', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'public-a'), (2, 1, 'check', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'public-b');
  `);
  return db;
}

/** Add valid gate and merge facts so the generic row checks exercise every new table. */
function withGateRows(db: Db): Db {
  const head = "1".repeat(40);
  const base = "2".repeat(40);
  const candidate = "3".repeat(40);
  db.exec(`
    INSERT INTO queue_public_correlation (repository_id, operation, intent_digest, public_id) VALUES
      (2, 'enqueue', '${"a".repeat(64)}', 'public-c'), (2, 'check', '${"a".repeat(64)}', 'public-d');
    INSERT INTO queue_preparation (repo, repository_id, app_id, installation_id, check_name, pull_id, pr_number,
      head_sha, base_sha, target_branch, public_id) VALUES
      ('example/first', 1, 1, 1, 'Gate', 'pull-a', 1, '${head}', '${base}', 'main', 'public-a'),
      ('example/second', 2, 1, 1, 'Gate', 'pull-b', 1, '${head}', '${base}', 'main', 'public-c');
    INSERT INTO queue_check_dispatch (public_id) VALUES ('public-b'), ('public-d');
  `);
  for (const card of [1, 2]) {
    const workRun = card === 1 ? 1 : 8;
    if (card === 2) db.exec(`INSERT INTO run (id, card_id, kind, attempt, launch_key, state, deadline_at, created_at)
      VALUES (${workRun}, ${card}, 'work', 2, 'routing-work-2', 'reserved', 10, 0);`);
    db.exec(`
      INSERT INTO routing_run_context (id, run_id, acceptance, host_load) VALUES (${card}, ${workRun}, '{}', '[]');
      UPDATE run SET state = 'starting', started_at = 0, external_ref = 'routing-run-${workRun}' WHERE id = ${workRun};
      INSERT INTO event (id, at, kind, card_id, run_id, actor, data)
        VALUES (${card + 2}, 0, 'RunSettingsObserved', ${card}, ${workRun}, 'test',
          '{"outcome":"applied","fact":{"external_ref":"routing-run-${workRun}","effective":{"runtime":"cli-ssh","model":"codex/model","effort":"high","speed":"standard"}}}');
      INSERT INTO routing_run_settings (id, run_id, runtime, model, effort, speed, observed_at, event_id)
        VALUES (${card}, ${workRun}, 'cli-ssh', 'codex/model', 'high', 'standard', 0, ${card + 2});
      UPDATE run SET state = 'failed', ended_at = 1, deadline_at = NULL WHERE id = ${workRun};
      UPDATE card SET stage = 'review', pr_number = ${card}, head_sha = '${head}' WHERE id = ${card};
      INSERT INTO run (id, card_id, kind, attempt, launch_key, state, base_sha, head_sha, review_pr_number, ended_at, created_at, result)
        VALUES (${card + 2}, ${card}, 'review', 1, 'review-${card}', 'succeeded', '${head}', '${head}', ${card}, 0, 0, '{"verdict":"approve"}');
      INSERT INTO gate_review (id, card_id, review_run_id, pr_number, head_sha)
        VALUES (${card}, ${card}, ${card + 2}, ${card}, '${head}');
      UPDATE card SET stage = 'gate' WHERE id = ${card};
      INSERT INTO gate_attempt
        (id, card_id, review_run_id, pr_number, head_sha, target_branch, base_sha, candidate_sha, started_at, deadline_at)
        VALUES (${card}, ${card}, ${card + 2}, ${card}, '${head}', 'main', '${base}', '${candidate}', 0, 10);
      UPDATE gate_attempt SET state = 'failed', finished_at = 1, failure = 'failed' WHERE id = ${card};
      INSERT INTO gate_triage (id, gate_attempt_id, evidence) VALUES (${card}, ${card}, '{}');
      UPDATE gate_attempt SET invalidated_at = 1 WHERE id = ${card};
      INSERT INTO gate_attempt
        (id, card_id, review_run_id, pr_number, head_sha, target_branch, base_sha, candidate_sha, started_at, deadline_at)
        VALUES (${card + 2}, ${card}, ${card + 2}, ${card}, '${head}', 'main', '${base}', '${candidate}', 1, 10);
      UPDATE gate_attempt SET state = 'passed', finished_at = 1 WHERE id = ${card + 2};
      UPDATE card SET stage = 'merge' WHERE id = ${card};
      INSERT INTO outbox (id, kind, dedupe_key, payload, card_id, created_at)
        VALUES (${card + 2}, 'merge', 'merge-${card}', '{}', ${card}, 1);
      INSERT INTO merge_intent (id, outbox_id, gate_attempt_id, project_id, batch_id)
        VALUES (${card}, ${card + 2}, ${card + 2}, 1, 1);
      INSERT INTO merge_observation (id, card_id, pr_number, head_sha, target_branch, base_sha, candidate_sha, gated, observed_at)
        VALUES (${card}, ${card}, ${card}, '${head}', 'main', '${base}', '${candidate}', 0, 2);
      UPDATE outbox SET state = 'cancelled' WHERE id = ${card + 2};
      UPDATE merge_intent SET resolved_at = 2, resolution = 'cancelled' WHERE id = ${card};
      UPDATE card SET stage = 'done', stage_since = 2, closed_at = 2, source_merged_at = 2 WHERE id = ${card};
      INSERT INTO routing_defect_followup (id, card_id, window_start, window_end, confirmed_at, confirmed_by, defects)
        VALUES (${card}, ${card}, 2, 604800002, 604800002, 1, '[]');
      UPDATE batch_card SET state = 'finished' WHERE card_id = ${card};
      INSERT INTO core_wait (id, card_id, cause, deadline_at, timeout_ms) VALUES (${card}, ${card}, 'candidate', NULL, 50);
    `);
  }
  return db;
}

// Sessions are ephemeral credentials and are removed on sign-out or expiry.
function tables(db: Db): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('schema_migration', 'session') ORDER BY name").all() as {
      name: string;
    }[]
  ).map((row) => row.name);
}

function snapshot(db: Db, table: string): string {
  return JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY id`).all(), (_key, value) =>
    value instanceof Uint8Array ? [...value] : value,
  );
}

test("every table has a delete guard and a reused-id guard, and connections turn recursive triggers on", () => {
  const db = twoRowsEach();
  const triggers = new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'").all() as { name: string }[]).map((t) => t.name));
  for (const table of tables(db)) {
    assert.ok(triggers.has(`${table}_no_delete`), `${table}_no_delete`);
    assert.ok(triggers.has(`${table}_no_reused_id`), `${table}_no_reused_id`);
  }
  assert.equal((db.prepare("PRAGMA recursive_triggers").get() as { recursive_triggers: number }).recursive_triggers, 1);
});

test("INSERT OR REPLACE, REPLACE, UPDATE OR REPLACE and DELETE change no row of any table", () => {
  const db = withGateRows(twoRowsEach());
  for (const table of tables(db)) {
    const before = snapshot(db, table);
    refuses(db, `INSERT OR REPLACE INTO ${table} SELECT * FROM ${table} WHERE id = 1`, GUARD);
    const id = table === "engine_loop_owner" ? 1 : 2;
    refuses(db, `REPLACE INTO ${table} SELECT * FROM ${table} WHERE id = ${id}`, GUARD);
    if (id === 1) {
      refuses(db, "UPDATE OR REPLACE engine_loop_owner SET id = 2 WHERE id = 1", /id = 1/);
      refuses(db, "INSERT INTO engine_loop_owner (id, expires_at) VALUES (2, 0)", /id = 1/);
    } else {
      // Log tables and released leases refuse any update first; every other table meets the delete guard.
      refuses(db, `UPDATE OR REPLACE ${table} SET id = 1 WHERE id = 2`, /never deleted or replaced|append-only|released, once/);
    }
    refuses(db, `DELETE FROM ${table} WHERE id = ${id}`, GUARD);
    assert.equal(snapshot(db, table), before, table);
  }
});

test("REPLACE on a unique index other than the id is refused (needs recursive triggers and the delete guards)", () => {
  const db = twoRowsEach();
  const cases: [string, string][] = [
    // Rule 2: reuse the launch key of run 1 for a new run.
    ["run", "INSERT OR REPLACE INTO run (card_id, kind, attempt, launch_key, state, ended_at, created_at) VALUES (3, 'work', 1, 'key-1', 'failed', 1, 0)"],
    // Rule 1: a second open run for card 1 would delete the first.
    ["run", "INSERT OR REPLACE INTO run (card_id, kind, attempt, launch_key, state, deadline_at, created_at) VALUES (1, 'review', 1, 'key-x', 'reserved', 9, 0)"],
    // Rule 6: renumber slot 2 onto the occupied slot 1, deleting it (UPDATE triggers only see slot 2).
    ["host_slot", "UPDATE OR REPLACE host_slot SET slot_no = 1 WHERE id = 2"],
    // Rule 8: give card 2 the task of card 1, deleting card 1.
    ["card", "UPDATE OR REPLACE card SET source_key = '1' WHERE id = 2"],
    // Rules 5 and 7: steal run 1's open lease on slot 1.
    ["slot_lease", "INSERT OR REPLACE INTO slot_lease (host_slot_id, run_id, acquired_at) VALUES (1, 2, 5)"],
    // Rule 6: replace the occupied slot 1 by a new row with the same number.
    ["host_slot", "INSERT OR REPLACE INTO host_slot (host_id, role, slot_no, created_at) VALUES (1, 'worker', 1, 0)"],
    // Rule 13: replace card 1's open stage interval.
    ["stage_interval", "INSERT OR REPLACE INTO stage_interval (card_id, stage, waiting_on, entered_at, created_at) VALUES (1, 'working', 'agent', 5, 5)"],
    // Rule 8: replace card 1 by another card with the same task.
    ["card", "INSERT OR REPLACE INTO card (project_id, source_key, title, url, stage_since, created_at) VALUES (1, '1', 'x', 'u', 0, 0)"],
    // Rules 9 and 10: take card 1's position in batch 1.
    ["batch_card", "INSERT OR REPLACE INTO batch_card (batch_id, card_id, project_id, position, created_at) VALUES (1, 2, 1, 0, 0)"],
    ["batch_forecast", "INSERT OR REPLACE INTO batch_forecast (batch_id, issued_at, sample_size) VALUES (1, 0, 0)"],
    // Rule 15: record the same outside action again.
    ["outbox", "INSERT OR REPLACE INTO outbox (kind, dedupe_key, payload, created_at) VALUES ('alert', 'key-1', '{}', 0)"],
    ["queue_public_correlation", "INSERT OR REPLACE INTO queue_public_correlation (repository_id, operation, intent_digest, public_id) SELECT repository_id, operation, intent_digest, 'public-c' FROM queue_public_correlation WHERE id = 1"],
    // Rule 16: a second entry for the same cause, or a second open entry of a kind.
    ["needs_owner", "INSERT OR REPLACE INTO needs_owner (card_id, kind, reason, cause_event_id, opened_at, created_at) VALUES (2, 'k', 'r', 1, 0, 0)"],
    ["needs_owner", "INSERT OR REPLACE INTO needs_owner (card_id, kind, reason, cause_event_id, opened_at, created_at) VALUES (1, 'run_failed', 'r', 2, 0, 0)"],
    // Settings and secrets are replaced only through an update, which keeps the row and is audited by the code.
    ["setting", "INSERT OR REPLACE INTO setting (key, value, updated_at, created_at) VALUES ('policy', '1', 0, 0)"],
    ["user", "INSERT OR REPLACE INTO user (name, created_at) VALUES ('owner', 0)"],
  ];
  for (const [table, sql] of cases) {
    const before = snapshot(db, table);
    refuses(db, sql, GUARD);
    assert.equal(snapshot(db, table), before, sql);
  }
});

test("REPLACE that reuses an existing id is refused even on a connection without recursive triggers", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "app-db-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "app.db");
  const app = withGateRows(twoRowsEach(rawFixture(openDatabase(file))));
  app.close();
  const raw = new DatabaseSync(file);
  t.after(() => raw.close());
  assert.equal((raw.prepare("PRAGMA recursive_triggers").get() as { recursive_triggers: number }).recursive_triggers, 0);
  // Reopen closed run 2, reopen released lease 2, retire occupied slot 1: each reuses an id.
  refuses(raw, "INSERT OR REPLACE INTO run (id, card_id, kind, attempt, launch_key, state, deadline_at, created_at) VALUES (2, 2, 'work', 1, 'key-2', 'reserved', 9, 0)", GUARD);
  refuses(raw, "INSERT OR REPLACE INTO slot_lease (id, host_slot_id, run_id, acquired_at) VALUES (2, 2, 2, 0)", GUARD);
  refuses(raw, "INSERT OR REPLACE INTO host_slot (id, host_id, role, slot_no, retired_at, created_at) VALUES (1, 1, 'worker', 1, 5, 0)", GUARD);
  for (const table of tables(raw)) refuses(raw, `INSERT OR REPLACE INTO ${table} SELECT * FROM ${table} WHERE id = 1`, GUARD);
  refuses(raw, "DELETE FROM card", GUARD);
});

test("UPDATE OR REPLACE cannot slip a column default past a trigger", () => {
  const db = twoRowsEach();
  db.exec("UPDATE batch_card SET state = 'finished' WHERE batch_id = 1");
  db.exec("UPDATE batch SET state = 'done', finished_at = 5 WHERE id = 1");
  // state NULL would become the default 'queued' after the trigger ran: a new card in a finished batch.
  refuses(db, "UPDATE OR REPLACE batch_card SET state = NULL WHERE id = 1", /finished/);
  // A closed run would become the default 'reserved'.
  refuses(db, "UPDATE OR REPLACE run SET state = NULL WHERE id = 2", /closed run/);
});

test("rule 20 and membership identity: no membership moves into a finished batch or to another card", () => {
  const db = twoRowsEach();
  db.exec(`
    INSERT INTO batch (id, project_id, name, state, started_at, created_at) VALUES (3, 1, 'b3', 'running', 0, 0);
    INSERT INTO batch (id, project_id, name, state, started_at, finished_at, created_at) VALUES (4, 1, 'b4', 'done', 0, 1, 0);
    INSERT INTO batch (id, project_id, name, state, started_at, finished_at, created_at) VALUES (5, 1, 'b5', 'stopped', 0, 1, 0);
    INSERT INTO card (id, project_id, source_key, title, url, stage_since, created_at) VALUES (4, 1, '4', 'x', 'u', 0, 0);
    INSERT INTO batch_card (id, batch_id, card_id, project_id, position, state, created_at) VALUES
      (3, 3, 4, 1, 0, 'queued', 0), (4, 2, 4, 1, 0, 'finished', 0), (5, 2, 2, 1, 1, 'removed', 0);
    UPDATE batch_card SET state = 'active' WHERE id = 1;
  `);
  // Memberships in every state, moved into a done or stopped batch.
  for (const [id, state] of [[3, "queued"], [1, "active"], [4, "finished"], [5, "removed"]] as const) {
    assert.equal((db.prepare("SELECT state FROM batch_card WHERE id = ?").get(id) as { state: string }).state, state);
    for (const batch of [4, 5]) refuses(db, `UPDATE batch_card SET batch_id = ${batch} WHERE id = ${id}`, /keeps its batch and card/);
  }
  // Moving a queued or active card between running batches, or to another card, is refused too.
  refuses(db, "UPDATE batch_card SET batch_id = 1 WHERE id = 3", /keeps its batch and card/);
  refuses(db, "UPDATE batch_card SET batch_id = 3, position = 5 WHERE id = 1", /keeps its batch and card/);
  refuses(db, "UPDATE batch_card SET card_id = 3 WHERE id = 4", /keeps its batch and card/);
  refuses(db, "UPDATE batch_card SET card_id = 4 WHERE id = 5", /keeps its batch and card/);
  // Within a finished batch no membership becomes active again.
  db.exec("UPDATE batch_card SET state = 'finished' WHERE id = 1; UPDATE batch_card SET state = 'removed' WHERE id = 2");
  db.exec("UPDATE batch SET state = 'done', finished_at = 5 WHERE id = 1");
  refuses(db, "UPDATE batch_card SET state = 'active' WHERE id = 1", /finished/);
  refuses(db, "UPDATE batch_card SET state = 'queued' WHERE id = 2", /finished/);
});

test("a membership moves only forward: finished and removed are final", () => {
  const db = twoRowsEach();
  db.exec("UPDATE batch_card SET state = 'removed' WHERE id = 2");
  db.exec("UPDATE batch_card SET state = 'finished' WHERE id = 1");
  db.exec("UPDATE batch SET state = 'done', finished_at = 5 WHERE id = 1");
  const counted = () => (db.prepare("SELECT count(*) AS n FROM batch_card WHERE batch_id = 1 AND state <> 'removed'").get() as { n: number }).n;
  assert.equal(counted(), 1);
  // removed -> finished would bring card 2 back into the done batch.
  refuses(db, "UPDATE batch_card SET state = 'finished' WHERE id = 2", /moves only/);
  refuses(db, "UPDATE batch_card SET state = 'removed' WHERE id = 1", /moves only/);
  refuses(db, "UPDATE OR REPLACE batch_card SET state = NULL WHERE id = 2", /moves only|finished/);
  assert.equal(counted(), 1);
  // Back from active to queued is refused as well; every forward step is allowed.
  db.exec("INSERT INTO batch_card (id, batch_id, card_id, project_id, position, created_at) VALUES (3, 2, 1, 1, 0, 0), (4, 2, 2, 1, 1, 0)");
  db.exec("UPDATE batch_card SET state = 'active' WHERE id = 3");
  refuses(db, "UPDATE batch_card SET state = 'queued' WHERE id = 3", /moves only/);
  db.exec("UPDATE batch_card SET state = 'finished' WHERE id = 3; UPDATE batch_card SET state = 'removed' WHERE id = 4");
});

test("ids are positive, so an explicit id of -1 or 0 can never block an automatic id", () => {
  const db = withGateRows(twoRowsEach());
  for (const table of tables(db)) {
    const columns = (db.prepare(`SELECT name FROM pragma_table_info('${table}') WHERE name <> 'id'`).all() as { name: string }[]).map((c) => c.name);
    for (const id of [-1, 0]) {
      refuses(db, `INSERT INTO ${table} (id, ${columns.join(", ")}) SELECT ${id}, ${columns.join(", ")} FROM ${table} WHERE id = 1`, /CHECK constraint failed: id > 0/);
    }
  }
  // SQLite shows the reused-id guard NEW.id = -1 for an insert without an id; such inserts keep working.
  db.exec("INSERT INTO event (at, kind, actor) VALUES (1, 'auto', 'test')");
  db.exec("INSERT INTO host (name, created_at) VALUES ('host-c', 0)");
  assert.equal((db.prepare("SELECT max(id) AS id FROM event").get() as { id: number }).id, 5);
});

/** Smaller constraints: each forbidden write must be refused by the named check, index or trigger. */
const CASES: { name: string; setup?: string; sql: string; error: RegExp }[] = [
  { name: "project.enabled is 0 or 1", sql: "UPDATE project SET enabled = 2 WHERE id = 1", error: /CHECK/ },
  { name: "host.enabled is 0 or 1", sql: "UPDATE host SET enabled = -1 WHERE id = 1", error: /CHECK/ },
  { name: "project.repo is owner/name", sql: "UPDATE project SET repo = 'acme' WHERE id = 1", error: /CHECK/ },
  { name: "project.repo has one slash", sql: "UPDATE project SET repo = 'acme/one/two' WHERE id = 1", error: /CHECK/ },
  { name: "a started batch has started_at", sql: "UPDATE batch SET started_at = NULL WHERE id = 1", error: /CHECK/ },
  { name: "only a finished batch has finished_at", sql: "UPDATE batch SET finished_at = 5 WHERE id = 1", error: /CHECK/ },
  { name: "a finished batch has finished_at", sql: "UPDATE batch SET state = 'done' WHERE id = 1", error: /CHECK/ },
  { name: "a batch does not finish before it started", sql: "UPDATE batch SET state = 'done', started_at = 5, finished_at = 4 WHERE id = 1", error: /CHECK/ },
  {
    name: "batch_card_member: a card is in a batch once",
    setup: "INSERT INTO batch_card (batch_id, card_id, project_id, position, state, created_at) VALUES (2, 1, 1, 0, 'finished', 0)",
    sql: "INSERT INTO batch_card (batch_id, card_id, project_id, position, state, created_at) VALUES (2, 1, 1, 1, 'finished', 0)",
    error: /UNIQUE constraint failed: batch_card.batch_id, batch_card.card_id/,
  },
  {
    name: "host_slot_number: a slot number is used once per host and role",
    sql: "INSERT INTO host_slot (host_id, role, slot_no, created_at) VALUES (1, 'worker', 1, 0)",
    error: /UNIQUE constraint failed: host_slot.host_id, host_slot.role, host_slot.slot_no/,
  },
  {
    name: "run_attempt: an attempt is used once per card and kind",
    setup: "INSERT INTO run (card_id, kind, attempt, launch_key, state, ended_at, created_at) VALUES (2, 'work', 1, 'k-a', 'failed', 1, 0)",
    sql: "INSERT INTO run (card_id, kind, attempt, launch_key, state, ended_at, created_at) VALUES (2, 'work', 1, 'k-b', 'failed', 1, 0)",
    error: /UNIQUE constraint failed: run.card_id, run.kind, run.attempt/,
  },
  { name: "run_identity_fixed: kind", sql: "UPDATE run SET kind = 'review' WHERE id = 1", error: /keeps its card/ },
  { name: "run_identity_fixed: attempt", sql: "UPDATE run SET attempt = 2 WHERE id = 1", error: /keeps its card/ },
  { name: "run_identity_fixed: card", sql: "UPDATE run SET card_id = 2 WHERE id = 1", error: /keeps its card/ },
  { name: "a closed run has no deadline", sql: "UPDATE run SET state = 'cancelled', ended_at = 1 WHERE id = 1", error: /CHECK/ },
  { name: "run.runtime is not empty", sql: "UPDATE run SET runtime = '' WHERE id = 1", error: /CHECK/ },
  { name: "run.model is not empty", sql: "UPDATE run SET model = '' WHERE id = 1", error: /CHECK/ },
  { name: "run.effort is not empty", sql: "UPDATE run SET effort = '' WHERE id = 1", error: /CHECK/ },
  { name: "run.error_class is not empty", sql: "UPDATE run SET error_class = '' WHERE id = 1", error: /CHECK/ },
  { name: "run.launch_key is not empty", sql: "INSERT INTO run (card_id, kind, attempt, launch_key, state, ended_at, created_at) VALUES (2, 'work', 1, '', 'failed', 1, 0)", error: /CHECK/ },
  { name: "card.source_key is not empty", sql: "UPDATE card SET source_key = '' WHERE id = 1", error: /CHECK/ },
  { name: "a transition changes the state", sql: "INSERT INTO run_transition (run_id, from_state, to_state, at, cause) VALUES (1, 'running', 'running', 0, 'x')", error: /CHECK/ },
  {
    name: "a finding is not fixed by its own run",
    setup: "INSERT INTO review_finding (id, run_id, severity, title, created_at) VALUES (1, 1, 'minor', 't', 0)",
    sql: "UPDATE review_finding SET fixed_by_run_id = 1 WHERE id = 1",
    error: /CHECK/,
  },
  { name: "a lease is not released before it was acquired", sql: "UPDATE slot_lease SET released_at = -1 WHERE id = 1", error: /CHECK/ },
  {
    name: "resolved_by only on a resolved entry",
    setup: "INSERT INTO needs_owner (id, card_id, kind, reason, cause_event_id, opened_at, created_at) VALUES (1, 1, 'k', 'r', 1, 0, 0)",
    sql: "UPDATE needs_owner SET resolved_by = 1 WHERE id = 1",
    error: /CHECK/,
  },
  { name: "json: run.result", sql: "UPDATE run SET result = 'x' WHERE id = 1", error: /CHECK/ },
  { name: "json: event.data", sql: "INSERT INTO event (at, kind, actor, data) VALUES (0, 'k', 'a', '{')", error: /CHECK/ },
  { name: "json: outbox.payload", sql: "INSERT INTO outbox (kind, dedupe_key, payload, created_at) VALUES ('send', 'k', 'x', 0)", error: /CHECK/ },
  {
    name: "json: needs_owner.options",
    sql: "INSERT INTO needs_owner (card_id, kind, reason, options, cause_event_id, opened_at, created_at) VALUES (1, 'k', 'r', '[', 1, 0, 0)",
    error: /CHECK/,
  },
  { name: "json: owner_action.detail", sql: "INSERT INTO owner_action (user_id, kind, at, detail) VALUES (1, 'k', 0, 'x')", error: /CHECK/ },
  { name: "json: setting.value", sql: "UPDATE setting SET value = 'x' WHERE id = 1", error: /CHECK/ },
  { name: "json: audit.detail", sql: "INSERT INTO audit (at, action, target, detail) VALUES (0, 'a', 't', 'x')", error: /CHECK/ },
];

for (const { name, setup, sql, error } of CASES) {
  test(`constraint: ${name}`, () => {
    const db = rawFixture();
    if (setup !== undefined) db.exec(setup);
    refuses(db, sql, error);
  });
}

test("E27: publication and explicit owner holds reject inconsistent SQL writes", () => {
  const db = rawFixture();
  db.exec(`
    UPDATE card SET stage = 'working' WHERE id = 1;
    INSERT INTO run (id, card_id, kind, attempt, launch_key, state, ended_at, created_at) VALUES
      (10, 1, 'work', 2, 'right-work', 'succeeded', 1, 0),
      (11, 2, 'work', 2, 'other-card', 'succeeded', 1, 0),
      (12, 1, 'fix', 1, 'right-fix', 'succeeded', 1, 0),
      (13, 1, 'review', 1, 'wrong-kind', 'succeeded', 1, 0),
      (14, 1, 'work', 3, 'failed-work', 'failed', 1, 0);
  `);
  for (const id of [11, 12, 13, 14]) {
    refuses(db, `UPDATE card SET publication_run_id = ${id}, publication_deadline_at = 30 WHERE id = 1`, /publication wait must match/);
  }
  db.exec("UPDATE card SET publication_run_id = 10, publication_deadline_at = 30 WHERE id = 1");
  refuses(db, "UPDATE card SET stage = 'review' WHERE id = 1", /publication wait must match/);
  db.exec("UPDATE card SET stage = 'fix', publication_run_id = 12 WHERE id = 1");
  refuses(db, "UPDATE card SET owner_held = 1 WHERE id = 1", /explicit owner hold/);
  refuses(db, "UPDATE card SET hold = 'blocked', hold_reason = 'held by the owner' WHERE id = 1", /explicit owner hold/);
  refuses(db, "UPDATE card SET hold = 'blocked', hold_reason = 'dependency', owner_held = 1 WHERE id = 1", /explicit owner hold/);
  db.exec("UPDATE card SET hold = 'blocked', hold_reason = 'held by the owner', owner_held = 1 WHERE id = 1");
  db.close();
});
