// Acceptance check 2: for each rule of section 4 that the database enforces (1-6, 8-18) and the trigger of rule
// 20, a forbidden write through raw SQL is refused. Each test first shows that the allowed neighbour of the
// forbidden write is accepted, so the refusal comes from the rule and not from something else.

import assert from "node:assert/strict";
import test from "node:test";
import {
  BATCH_CARD_STATES,
  BATCH_STATES,
  CARD_HOLDS,
  CARD_RISKS,
  CARD_SIZES,
  CARD_SOURCES,
  CARD_STAGES,
  FINDING_SEVERITIES,
  HOST_STATES,
  OUTBOX_KINDS,
  OUTBOX_STATES,
  RUN_KINDS,
  RUN_STATES,
  SLOT_ROLES,
  WAITING_ON,
  type Db,
} from "../src/db/index.ts";
import { rawFixture } from "./support/db.ts";

const UNIQUE = /UNIQUE constraint failed/;
const CHECK = /CHECK constraint failed/;
const FOREIGN_KEY = /FOREIGN KEY constraint failed/;

function refuses(db: Db, sql: string, error: RegExp): void {
  assert.throws(() => db.exec(sql), error, sql);
}

test("rule 1: a card has at most one open run", () => {
  const db = rawFixture();
  for (const state of ["reserved", "starting", "running", "unknown"]) {
    refuses(
      db,
      `INSERT INTO run (card_id, kind, attempt, launch_key, state, started_at, deadline_at, created_at)
       VALUES (1, 'review', 1, 'key-x-${state}', '${state}', 0, 10, 0)`,
      /UNIQUE constraint failed: run.card_id/,
    );
  }
  db.exec(`INSERT INTO run (card_id, kind, attempt, launch_key, state, ended_at, created_at)
           VALUES (1, 'review', 1, 'key-closed', 'failed', 1, 0)`);
  db.exec("UPDATE slot_lease SET released_at = 1 WHERE run_id = 1");
  db.exec("UPDATE run SET state = 'cancelled', ended_at = 1, deadline_at = NULL WHERE id = 1");
  db.exec(`INSERT INTO run (card_id, kind, attempt, launch_key, state, deadline_at, created_at)
           VALUES (1, 'work', 2, 'key-2', 'reserved', 10, 0)`);
  refuses(db, "UPDATE run SET state = 'reserved', ended_at = NULL, deadline_at = 5 WHERE launch_key = 'key-closed'", /closed run/);
});

test("rule 2: a launch key is used once", () => {
  const db = rawFixture();
  refuses(
    db,
    `INSERT INTO run (card_id, kind, attempt, launch_key, state, deadline_at, created_at)
     VALUES (2, 'work', 1, 'key-1', 'reserved', 10, 0)`,
    /UNIQUE constraint failed: run.launch_key/,
  );
  db.exec(`INSERT INTO run (card_id, kind, attempt, launch_key, state, deadline_at, created_at)
           VALUES (2, 'work', 1, 'key-2', 'reserved', 10, 0)`);
});

test("rule 3: an open run always has a deadline", () => {
  const db = rawFixture();
  for (const state of ["reserved", "starting", "running", "unknown"]) {
    refuses(
      db,
      `INSERT INTO run (card_id, kind, attempt, launch_key, state, started_at, created_at)
       VALUES (2, 'work', 1, 'key-${state}', '${state}', 0, 0)`,
      CHECK,
    );
  }
  refuses(db, "UPDATE run SET deadline_at = NULL WHERE id = 1", CHECK);
  db.exec(`INSERT INTO run (card_id, kind, attempt, launch_key, state, ended_at, created_at)
           VALUES (2, 'work', 1, 'key-closed', 'succeeded', 5, 0)`);
});

test("rule 4: a closed run has an end time, not before its start", () => {
  const db = rawFixture();
  for (const state of ["succeeded", "failed", "cancelled"]) {
    refuses(
      db,
      `INSERT INTO run (card_id, kind, attempt, launch_key, state, started_at, created_at)
       VALUES (2, 'work', 1, 'key-${state}', '${state}', 5, 0)`,
      CHECK,
    );
    refuses(
      db,
      `INSERT INTO run (card_id, kind, attempt, launch_key, state, started_at, ended_at, created_at)
       VALUES (2, 'work', 1, 'key-${state}', '${state}', 5, 4, 0)`,
      CHECK,
    );
  }
  refuses(db, "UPDATE run SET state = 'failed' WHERE id = 1", CHECK);
  refuses(db, "UPDATE run SET ended_at = 3 WHERE id = 1", CHECK);
  db.exec(`INSERT INTO run (card_id, kind, attempt, launch_key, state, started_at, ended_at, created_at)
           VALUES (2, 'work', 1, 'key-ok', 'succeeded', 5, 5, 0)`);
});

test("rule 5: a slot holds at most one run, and a run holds at most one slot", () => {
  const db = rawFixture();
  db.exec(`INSERT INTO run (id, card_id, kind, attempt, launch_key, state, deadline_at, created_at)
           VALUES (2, 2, 'work', 1, 'key-2', 'reserved', 10, 0)`);
  refuses(db, "INSERT INTO slot_lease (host_slot_id, run_id, acquired_at) VALUES (1, 2, 1)", UNIQUE);
  refuses(db, "INSERT INTO slot_lease (host_slot_id, run_id, acquired_at) VALUES (2, 1, 1)", UNIQUE);
  db.exec("INSERT INTO slot_lease (host_slot_id, run_id, acquired_at) VALUES (2, 2, 1)");
  db.exec("UPDATE slot_lease SET released_at = 2 WHERE run_id = 1");
  db.exec("INSERT INTO slot_lease (host_slot_id, run_id, acquired_at, released_at) VALUES (1, 2, 3, 4)");
  db.exec("UPDATE slot_lease SET released_at = 5 WHERE run_id = 2 AND released_at IS NULL");
  db.exec("INSERT INTO slot_lease (host_slot_id, run_id, acquired_at) VALUES (1, 2, 6)");
});

test("rule 6: capacity cannot drop below what is in use", () => {
  const db = rawFixture();
  refuses(db, "UPDATE host_slot SET retired_at = 5 WHERE id = 1", /open lease/);
  db.exec("UPDATE host_slot SET retired_at = 5 WHERE id = 2");
  db.exec(`INSERT INTO run (id, card_id, kind, attempt, launch_key, state, deadline_at, created_at)
           VALUES (2, 2, 'work', 1, 'key-2', 'reserved', 10, 0)`);
  refuses(db, "INSERT INTO slot_lease (host_slot_id, run_id, acquired_at) VALUES (2, 2, 6)", /retired/);
  // A retired slot stays retired.
  refuses(db, "UPDATE host_slot SET retired_at = NULL WHERE id = 2", /stays retired/);
  // An open lease never moves: not to a free slot, not to another run, not to another start time.
  db.exec("INSERT INTO host_slot (id, host_id, role, slot_no, created_at) VALUES (3, 1, 'worker', 3, 0)");
  refuses(db, "UPDATE slot_lease SET host_slot_id = 3 WHERE id = 1", /released, once/);
  refuses(db, "UPDATE slot_lease SET run_id = 2 WHERE id = 1", /released, once/);
  refuses(db, "UPDATE slot_lease SET acquired_at = 1 WHERE id = 1", /released, once/);
  // A released lease cannot be reopened or moved onto the retired slot.
  db.exec("UPDATE slot_lease SET released_at = 7 WHERE id = 1");
  refuses(db, "UPDATE slot_lease SET released_at = NULL WHERE id = 1", /released, once/);
  refuses(db, "UPDATE slot_lease SET host_slot_id = 2 WHERE id = 1", /released, once/);
  db.exec("UPDATE host_slot SET retired_at = 8 WHERE id = 1");
});

test("rule 8: one card per task and one card per pull request within a project", () => {
  const db = rawFixture();
  refuses(
    db,
    `INSERT INTO card (project_id, source_key, title, url, stage_since, created_at) VALUES (1, '1', 'x', 'u', 0, 0)`,
    UNIQUE,
  );
  db.exec(`INSERT INTO card (project_id, source_key, title, url, stage_since, created_at) VALUES (2, '2', 'x', 'u', 0, 0)`);
  db.exec("UPDATE card SET pr_number = 7 WHERE id = 1");
  refuses(db, "UPDATE card SET pr_number = 7 WHERE id = 2", UNIQUE);
  db.exec("UPDATE card SET pr_number = 7 WHERE id = 3");
  db.exec("UPDATE card SET pr_number = NULL WHERE id = 1");
  db.exec("UPDATE card SET pr_number = 7 WHERE id = 2");
});

test("rule 9: a card is in at most one batch that is not finished", () => {
  const db = rawFixture();
  db.exec("INSERT INTO batch_card (id, batch_id, card_id, project_id, position, created_at) VALUES (1, 1, 1, 1, 0, 0)");
  refuses(db, "INSERT INTO batch_card (batch_id, card_id, project_id, position, created_at) VALUES (2, 1, 1, 0, 0)", UNIQUE);
  db.exec("UPDATE batch_card SET state = 'active' WHERE id = 1");
  refuses(
    db,
    "INSERT INTO batch_card (batch_id, card_id, project_id, position, state, created_at) VALUES (2, 1, 1, 0, 'active', 0)",
    UNIQUE,
  );
  db.exec("UPDATE batch_card SET state = 'finished' WHERE id = 1");
  db.exec("INSERT INTO batch_card (batch_id, card_id, project_id, position, created_at) VALUES (2, 1, 1, 0, 0)");
  // A finished membership never becomes open again (so rule 9 cannot be broken by an update either).
  refuses(db, "UPDATE batch_card SET state = 'queued' WHERE id = 1", /moves only/);
});

test("rule 10: positions in a batch are unique", () => {
  const db = rawFixture();
  db.exec("INSERT INTO batch_card (id, batch_id, card_id, project_id, position, created_at) VALUES (1, 1, 1, 1, 0, 0)");
  refuses(db, "INSERT INTO batch_card (batch_id, card_id, project_id, position, created_at) VALUES (1, 2, 1, 0, 0)", UNIQUE);
  db.exec("INSERT INTO batch_card (batch_id, card_id, project_id, position, created_at) VALUES (2, 2, 1, 0, 0)");
  db.exec("UPDATE batch_card SET state = 'removed' WHERE id = 1");
  db.exec("INSERT INTO batch_card (batch_id, card_id, project_id, position, created_at) VALUES (1, 1, 1, 0, 0)");
});

test("rule 11: a batch only holds cards of its own project", () => {
  const db = rawFixture();
  // Card 3 belongs to project 2, batch 1 to project 1: no value of project_id satisfies both references.
  refuses(db, "INSERT INTO batch_card (batch_id, card_id, project_id, position, created_at) VALUES (1, 3, 1, 0, 0)", FOREIGN_KEY);
  refuses(db, "INSERT INTO batch_card (batch_id, card_id, project_id, position, created_at) VALUES (1, 3, 2, 0, 0)", FOREIGN_KEY);
  db.exec("INSERT INTO batch_card (id, batch_id, card_id, project_id, position, created_at) VALUES (1, 1, 1, 1, 0, 0)");
  refuses(db, "UPDATE batch_card SET card_id = 3 WHERE id = 1", /keeps its batch and card/);
  refuses(db, "UPDATE card SET project_id = 2, source_key = '99' WHERE id = 1", FOREIGN_KEY);
});

test("rule 12: a card does not depend on itself", () => {
  const db = rawFixture();
  refuses(db, "INSERT INTO card_dependency (card_id, depends_on_card_id, created_at) VALUES (1, 1, 0)", CHECK);
  db.exec("INSERT INTO card_dependency (id, card_id, depends_on_card_id, created_at) VALUES (1, 1, 2, 0)");
  refuses(db, "UPDATE card_dependency SET depends_on_card_id = 1 WHERE id = 1", CHECK);
});

test("rule 13: a card has at most one open stage interval", () => {
  const db = rawFixture();
  refuses(
    db,
    "INSERT INTO stage_interval (card_id, stage, waiting_on, entered_at, created_at) VALUES (1, 'working', 'agent', 1, 1)",
    UNIQUE,
  );
  db.exec("UPDATE stage_interval SET left_at = 1 WHERE card_id = 1 AND left_at IS NULL");
  db.exec("INSERT INTO stage_interval (card_id, stage, waiting_on, entered_at, created_at) VALUES (1, 'working', 'agent', 1, 1)");
  refuses(db, "UPDATE stage_interval SET left_at = NULL WHERE card_id = 1 AND stage = 'up_next'", UNIQUE);
  // A duration is never negative.
  refuses(db, "UPDATE stage_interval SET left_at = 0 WHERE card_id = 1 AND stage = 'working'", CHECK);
});

test("rule 14: log tables are never changed or deleted", () => {
  const db = rawFixture();
  db.exec("INSERT INTO run_transition (run_id, from_state, to_state, at, cause) VALUES (1, NULL, 'reserved', 0, 'granted')");
  db.exec("INSERT INTO audit (at, user_id, action, target) VALUES (0, 1, 'setting.set', 'setting:x')");
  refuses(db, "UPDATE event SET kind = 'other'", /append-only|never deleted/);
  refuses(db, "DELETE FROM event", /append-only|never deleted/);
  refuses(db, "UPDATE run_transition SET cause = 'other'", /append-only|never deleted/);
  refuses(db, "DELETE FROM run_transition", /append-only|never deleted/);
  refuses(db, "UPDATE audit SET action = 'other'", /append-only|never deleted/);
  refuses(db, "DELETE FROM audit", /append-only|never deleted/);
  refuses(db, "INSERT OR REPLACE INTO event (id, at, kind, actor) VALUES (1, 0, 'replaced', 'test')", /append-only|never deleted/);
  refuses(db, "REPLACE INTO run_transition (id, run_id, to_state, at, cause) VALUES (1, 1, 'running', 0, 'x')", /append-only|never deleted/);
  refuses(db, "INSERT OR REPLACE INTO audit (id, at, action, target) VALUES (1, 0, 'x', 'y')", /append-only|never deleted/);
  assert.equal((db.prepare("SELECT kind FROM event WHERE id = 1").get() as { kind: string }).kind, "test");
  db.exec("INSERT INTO event (at, kind, actor) VALUES (1, 'next', 'test')");
});

test("rule 15: an outside action is recorded once", () => {
  const db = rawFixture();
  db.exec(`INSERT INTO outbox (kind, dedupe_key, payload, created_at) VALUES ('launch', 'key-1', '{}', 0)`);
  refuses(db, `INSERT INTO outbox (kind, dedupe_key, payload, created_at) VALUES ('alert', 'key-1', '{}', 0)`, UNIQUE);
  db.exec(`INSERT INTO outbox (kind, dedupe_key, payload, created_at) VALUES ('alert', 'alert:needs_owner:1', '{}', 0)`);
});

test("rule 16: one entry per cause, one open entry per kind, and a card or a batch but not both", () => {
  const db = rawFixture();
  db.exec("INSERT INTO event (id, at, kind, actor) VALUES (2, 0, 'test', 'test'), (3, 0, 'test', 'test'), (4, 0, 'test', 'test')");
  const entry = (cause: number, subject: string, kind = "run_failed") =>
    `INSERT INTO needs_owner (${subject.split("=")[0]}, kind, reason, cause_event_id, opened_at, created_at)
     VALUES (${subject.split("=")[1]}, '${kind}', 'why', ${cause}, 0, 0)`;
  db.exec(entry(1, "card_id=1"));
  refuses(db, entry(1, "card_id=2"), UNIQUE);
  refuses(db, entry(2, "card_id=1"), UNIQUE);
  db.exec(entry(2, "card_id=1", "attempts_used"));
  db.exec("UPDATE needs_owner SET resolved_at = 1, resolution = 'retry' WHERE cause_event_id = 1");
  db.exec(entry(3, "card_id=1"));
  db.exec(entry(4, "batch_id=1", "batch_stuck"));
  db.exec("INSERT INTO event (id, at, kind, actor) VALUES (5, 0, 'test', 'test'), (6, 0, 'test', 'test')");
  refuses(db, entry(5, "batch_id=1", "batch_stuck"), UNIQUE);
  refuses(
    db,
    `INSERT INTO needs_owner (card_id, batch_id, kind, reason, cause_event_id, opened_at, created_at)
     VALUES (2, 1, 'k', 'why', 6, 0, 0)`,
    CHECK,
  );
  refuses(
    db,
    `INSERT INTO needs_owner (kind, reason, cause_event_id, opened_at, created_at) VALUES ('k', 'why', 6, 0, 0)`,
    CHECK,
  );
  refuses(db, "UPDATE needs_owner SET batch_id = 1 WHERE cause_event_id = 3", CHECK);
});

test("rule 17: amounts are never negative", () => {
  const db = rawFixture();
  db.exec("INSERT INTO outbox (id, kind, dedupe_key, payload, created_at) VALUES (1, 'launch', 'k', '{}', 0)");
  db.exec("INSERT INTO batch_card (id, batch_id, card_id, project_id, position, created_at) VALUES (1, 1, 1, 1, 0, 0)");
  db.exec("INSERT INTO secret (id, name, ciphertext, nonce, key_version, updated_at, created_at) VALUES (1, 's', x'00', x'00', 1, 0, 0)");
  const cases: [string, string, number][] = [
    ["run", "tokens_in", -1],
    ["run", "tokens_out", -1],
    ["run", "cost", -0.01],
    ["run", "nudges", -1],
    ["outbox", "attempts", -1],
    ["batch", "parallel_limit", 0],
    ["batch_card", "position", -1],
    ["host_slot", "slot_no", 0],
    ["card", "pr_number", 0],
    ["secret", "key_version", 0],
  ];
  for (const [table, column, bad] of cases) {
    refuses(db, `UPDATE ${table} SET ${column} = ${bad} WHERE id = 1`, CHECK);
  }
  // attempt is part of a run's identity, so it is checked on insert.
  refuses(
    db,
    "INSERT INTO run (card_id, kind, attempt, launch_key, state, ended_at, created_at) VALUES (2, 'work', 0, 'k0', 'failed', 1, 0)",
    CHECK,
  );
  db.exec("UPDATE run SET tokens_in = 0, tokens_out = 0, cost = 0, nudges = 0 WHERE id = 1");
  db.exec("UPDATE outbox SET attempts = 0 WHERE id = 1");
  db.exec("UPDATE batch_card SET position = 0 WHERE id = 1");
});

/** Every enumeration column, with its list in src/db/enums.ts and a row to change. */
const ENUMERATIONS: { table: string; column: string; values: readonly string[] }[] = [
  { table: "card", column: "stage", values: CARD_STAGES },
  { table: "card", column: "hold", values: CARD_HOLDS },
  { table: "card", column: "source", values: CARD_SOURCES },
  { table: "card", column: "size", values: CARD_SIZES },
  { table: "card", column: "risk", values: CARD_RISKS },
  { table: "batch", column: "state", values: BATCH_STATES },
  { table: "batch_card", column: "state", values: BATCH_CARD_STATES },
  { table: "run", column: "kind", values: RUN_KINDS },
  { table: "run", column: "state", values: RUN_STATES },
  { table: "run_transition", column: "from_state", values: RUN_STATES },
  { table: "run_transition", column: "to_state", values: RUN_STATES },
  { table: "review_finding", column: "severity", values: FINDING_SEVERITIES },
  { table: "stage_interval", column: "stage", values: CARD_STAGES },
  { table: "stage_interval", column: "waiting_on", values: WAITING_ON },
  { table: "host", column: "state", values: HOST_STATES },
  { table: "host_slot", column: "role", values: SLOT_ROLES },
  { table: "outbox", column: "kind", values: OUTBOX_KINDS },
  { table: "outbox", column: "state", values: OUTBOX_STATES },
];

test("rule 18: every enumeration is a CHECK whose list matches the code, and an unknown value is refused", () => {
  const db = rawFixture();
  const tables = new Map(
    (db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table'").all() as { name: string; sql: string }[]).map(
      (row) => [row.name, row.sql],
    ),
  );
  for (const { table, column, values } of ENUMERATIONS) {
    const sql = tables.get(table) ?? "";
    const match = new RegExp(`CHECK \\(${column} IN \\(([^)]*)\\)\\)`).exec(sql);
    assert.ok(match, `${table}.${column} has an IN check`);
    const listed = (match[1] ?? "").split(",").map((value) => value.trim().replace(/^'|'$/g, ""));
    assert.deepEqual(listed, [...values], `${table}.${column} matches the code`);
  }
  // Insert each table's row once, then try an unknown value in every enumeration column.
  db.exec(`
    INSERT INTO run_transition (id, run_id, from_state, to_state, at, cause) VALUES (1, 1, NULL, 'reserved', 0, 'x');
    INSERT INTO review_finding (id, run_id, severity, title, created_at) VALUES (1, 1, 'minor', 't', 0);
    INSERT INTO outbox (id, kind, dedupe_key, payload, created_at) VALUES (1, 'launch', 'k', '{}', 0);
    INSERT INTO batch_card (id, batch_id, card_id, project_id, position, created_at) VALUES (1, 1, 1, 1, 0, 0);
  `);
  for (const { table, column } of ENUMERATIONS) {
    if (table === "run_transition") {
      const values = column === "from_state" ? "'bogus', 'running'" : "NULL, 'bogus'";
      refuses(db, `INSERT INTO run_transition (run_id, from_state, to_state, at, cause) VALUES (1, ${values}, 0, 'x')`, CHECK);
      continue;
    }
    if (table === "run" && column === "kind") {
      // kind is part of a run's identity, so it is checked on insert.
      refuses(
        db,
        "INSERT INTO run (card_id, kind, attempt, launch_key, state, ended_at, created_at) VALUES (2, 'bogus', 1, 'kb', 'failed', 1, 0)",
        CHECK,
      );
      continue;
    }
    if (table === "batch_card") {
      // The forward-only state trigger answers an update first, so the CHECK is tried on insert.
      refuses(db, "INSERT INTO batch_card (batch_id, card_id, project_id, position, state, created_at) VALUES (2, 2, 1, 5, 'bogus', 0)", CHECK);
      continue;
    }
    const where = table === "stage_interval" ? "card_id = 1" : "id = 1";
    refuses(db, `UPDATE ${table} SET ${column} = 'bogus' WHERE ${where}`, CHECK);
  }
});

test("rule 20: a finished batch refuses new cards", () => {
  const db = rawFixture();
  db.exec("INSERT INTO batch_card (id, batch_id, card_id, project_id, position, created_at) VALUES (1, 1, 1, 1, 0, 0)");
  db.exec("UPDATE batch_card SET state = 'removed' WHERE id = 1");
  for (const state of ["done", "stopped"]) {
    db.exec(`UPDATE batch SET state = '${state}', finished_at = 5 WHERE id = 1`);
    refuses(db, "INSERT INTO batch_card (batch_id, card_id, project_id, position, created_at) VALUES (1, 2, 1, 1, 0)", /finished/);
    refuses(db, "UPDATE batch_card SET state = 'queued' WHERE id = 1", /finished/);
    refuses(db, "INSERT INTO batch_card (batch_id, card_id, project_id, position, state, created_at) VALUES (1, 2, 1, 9, 'removed', 0)", /finished/);
  }
  db.exec("INSERT INTO batch_card (batch_id, card_id, project_id, position, created_at) VALUES (2, 2, 1, 0, 0)");
});

test("further guards: closed runs, run identity, card closing, resolutions, JSON and types", () => {
  const db = rawFixture();
  // A run keeps its identity, and a closed run never reopens.
  refuses(db, "UPDATE run SET card_id = 2 WHERE id = 1", /keeps its card/);
  refuses(db, "UPDATE run SET launch_key = 'other' WHERE id = 1", /keeps its card/);
  refuses(db, "UPDATE run SET state = 'running' WHERE id = 1", CHECK); // running needs started_at
  db.exec("UPDATE run SET state = 'succeeded', ended_at = 1, deadline_at = NULL WHERE id = 1");
  refuses(db, "UPDATE run SET state = 'failed' WHERE id = 1", /closed run/);
  // A card is closed exactly while it is done or dropped; a hold reason only while held.
  refuses(db, "UPDATE card SET stage = 'done' WHERE id = 2", CHECK);
  refuses(db, "UPDATE card SET closed_at = 1 WHERE id = 2", CHECK);
  db.exec("UPDATE card SET stage = 'dropped', closed_at = 1 WHERE id = 2");
  refuses(db, "UPDATE card SET hold_reason = 'x' WHERE id = 3", CHECK);
  db.exec("UPDATE card SET hold = 'blocked', hold_reason = 'x' WHERE id = 3");
  // A resolution needs a time and a time needs a resolution.
  db.exec("INSERT INTO needs_owner (id, card_id, kind, reason, cause_event_id, opened_at, created_at) VALUES (1, 1, 'k', 'r', 1, 5, 5)");
  refuses(db, "UPDATE needs_owner SET resolved_at = 6 WHERE id = 1", CHECK);
  refuses(db, "UPDATE needs_owner SET resolved_at = 4, resolution = 'x' WHERE id = 1", CHECK);
  // JSON columns hold JSON; STRICT tables refuse values of the wrong type; commits are full hex ids.
  refuses(db, "INSERT INTO outbox (kind, dedupe_key, payload, created_at) VALUES ('launch', 'k2', 'not json', 0)", CHECK);
  refuses(db, "UPDATE run SET result = '{' WHERE id = 1", CHECK);
  refuses(db, "UPDATE run SET tokens_in = 'many' WHERE id = 1", /cannot store TEXT value in INTEGER column/);
  refuses(db, "UPDATE card SET head_sha = 'abc' WHERE id = 1", CHECK);
  refuses(db, `UPDATE card SET head_sha = '${"A".repeat(40)}' WHERE id = 1`, CHECK);
  db.exec(`UPDATE card SET head_sha = '${"a".repeat(40)}' WHERE id = 1`);
  // Foreign keys are on.
  refuses(db, "INSERT INTO run (card_id, kind, attempt, launch_key, state, deadline_at, created_at) VALUES (99, 'work', 1, 'k9', 'reserved', 1, 0)", FOREIGN_KEY);
  refuses(db, "DELETE FROM card WHERE id = 1", /never deleted/);
});

// Migration 5 (engine state the loop reads instead of the log) ---------------------------------------------------

test("rule 21: a waived dependency stays waived, and is not waived before it existed", () => {
  const db = rawFixture();
  db.exec("INSERT INTO card_dependency (id, card_id, depends_on_card_id, created_at) VALUES (1, 1, 2, 10)");
  refuses(db, "UPDATE card_dependency SET waived_at = 5 WHERE id = 1", CHECK);
  db.exec("UPDATE card_dependency SET waived_at = 20 WHERE id = 1");
  db.exec("UPDATE card_dependency SET waived_at = 20 WHERE id = 1");
  refuses(db, "UPDATE card_dependency SET waived_at = 30 WHERE id = 1", /a waived dependency stays waived/);
  refuses(db, "UPDATE card_dependency SET waived_at = NULL WHERE id = 1", /a waived dependency stays waived/);
});

test("rule 21: a blocked entry names dependencies of its own card, and keeps them", () => {
  const db = rawFixture();
  db.exec("INSERT INTO card_dependency (id, card_id, depends_on_card_id, created_at) VALUES (1, 1, 2, 0)");
  db.exec("INSERT INTO event (id, at, kind, actor) VALUES (2, 0, 'test', 'test'), (3, 0, 'test', 'test'), (4, 0, 'test', 'test'), (5, 0, 'test', 'test')");
  const insert = (event: number, kind: string, ids: string) =>
    `INSERT INTO needs_owner (card_id, kind, reason, cause_event_id, opened_at, created_at, dependency_ids)
     VALUES (1, '${kind}', 'r', ${event}, 0, 0, '${ids}')`;
  refuses(db, insert(2, "blocked", "[3]"), /a blocked entry names dependencies of its own card/);
  refuses(db, insert(2, "blocked", "[\"2\"]"), /a blocked entry names dependencies of its own card/);
  refuses(db, insert(2, "run_failed", "[2]"), /a blocked entry names dependencies of its own card/);
  refuses(db, insert(2, "blocked", "{}"), CHECK);
  db.exec(insert(2, "blocked", "[2]"));
  refuses(db, "UPDATE needs_owner SET dependency_ids = '[]' WHERE cause_event_id = 2", /an entry keeps its dependencies/);
  // Also on update, plain or OR REPLACE (migration 6): the entry cannot move to a card without that dependency or
  // become another kind while it keeps the ids.
  for (const verb of ["UPDATE", "UPDATE OR REPLACE"]) {
    refuses(db, `${verb} needs_owner SET card_id = 2 WHERE cause_event_id = 2`, /a blocked entry names dependencies of its own card/);
    refuses(db, `${verb} needs_owner SET kind = 'run_failed' WHERE cause_event_id = 2`, /a blocked entry names dependencies of its own card/);
    refuses(db, `${verb} needs_owner SET card_id = 2, kind = 'run_failed' WHERE cause_event_id = 2`, /a blocked entry names dependencies of its own card/);
  }
  // A card that has the same dependency may hold the entry.
  db.exec("INSERT INTO card_dependency (id, card_id, depends_on_card_id, created_at) VALUES (2, 3, 2, 0)");
  db.exec("UPDATE needs_owner SET card_id = 3 WHERE cause_event_id = 2");
  db.exec("UPDATE needs_owner SET resolved_at = 1, resolution = 'remove_dependency' WHERE cause_event_id = 2");
});

test("rule 22: an entry names a run of its own card, and keeps it", () => {
  const db = rawFixture();
  db.exec(`INSERT INTO run (id, card_id, kind, attempt, launch_key, state, ended_at, created_at)
           VALUES (2, 2, 'work', 1, 'key-2', 'failed', 1, 0)`);
  db.exec("INSERT INTO event (id, at, kind, actor) VALUES (2, 0, 'test', 'test'), (3, 0, 'test', 'test'), (4, 0, 'test', 'test')");
  db.exec(`INSERT INTO needs_owner (id, card_id, kind, reason, cause_event_id, opened_at, created_at, run_id)
           VALUES (1, 1, 'run_failed', 'r', 1, 0, 0, 1)`);
  refuses(db, `INSERT INTO needs_owner (card_id, kind, reason, cause_event_id, opened_at, created_at, run_id)
               VALUES (1, 'attempts_used', 'r', 2, 0, 0, 2)`, /an entry names a run of its own card/);
  refuses(db, `INSERT INTO needs_owner (batch_id, kind, reason, cause_event_id, opened_at, created_at, run_id)
               VALUES (1, 'batch_stuck', 'r', 3, 0, 0, 1)`, /an entry names a run of its own card/);
  db.exec(`INSERT INTO needs_owner (card_id, kind, reason, cause_event_id, opened_at, created_at) VALUES (1, 'blocked', 'r', 4, 0, 0)`);
  refuses(db, "UPDATE needs_owner SET run_id = NULL WHERE id = 1", /an entry keeps its run/);
  // Moving the entry to another card would leave it naming a run of a different card (M4 of the second re-check).
  refuses(db, "UPDATE needs_owner SET card_id = 2 WHERE id = 1", /an entry names a run of its own card/);
  refuses(db, "UPDATE needs_owner SET card_id = NULL, batch_id = 1 WHERE id = 1", /an entry names a run of its own card/);
  db.exec("UPDATE needs_owner SET resolved_at = 1, resolution = 'retry' WHERE id = 1");
});

test("rule 23: a consumed observation is kept once and never changed or deleted", () => {
  const db = rawFixture();
  db.exec("INSERT INTO run_observation (id, run_id, observation_id, created_at) VALUES (1, 1, 'obs-1', 0)");
  refuses(db, "INSERT INTO run_observation (run_id, observation_id, created_at) VALUES (1, 'obs-1', 1)", UNIQUE);
  refuses(db, "INSERT INTO run_observation (run_id, observation_id, created_at) VALUES (1, '', 1)", CHECK);
  refuses(db, "INSERT INTO run_observation (run_id, observation_id, created_at) VALUES (99, 'obs-2', 1)", FOREIGN_KEY);
  refuses(db, "UPDATE run_observation SET observation_id = 'obs-9' WHERE id = 1", /append-only/);
  refuses(db, "DELETE FROM run_observation WHERE id = 1", /never deleted/);
  db.exec("INSERT INTO run_observation (run_id, observation_id, created_at) VALUES (1, 'obs-2', 1)");
});
