// Acceptance checks 1 and 5: the migrations alone create the database, an exported copy opens as the same
// database, and opening a migrated database is fast.

import assert from "node:assert/strict";
import fs, { existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import {
  MIGRATIONS,
  exportDatabase,
  getCard,
  getInstallationId,
  getOutbox,
  getSecretRevision,
  getProject,
  getRun,
  insertCard,
  insertProject,
  listRunObservations,
  openDatabase,
  updateRun,
  type Db,
} from "../src/db/index.ts";
import { sql as blockedEntryDependencies } from "../src/db/migrations/0006-blocked-entry-dependencies.ts";
import { rawFixture } from "./support/db.ts";

const TABLES = [
  "audit", "batch", "batch_card", "batch_forecast", "card", "card_dependency", "core_wait", "engine_loop_owner", "event", "gate_attempt", "gate_review", "gate_triage",
  "host", "host_slot", "merge_intent", "merge_observation", "needs_owner",
  "outbox", "owner_action", "project", "queue_check_dispatch", "queue_preparation", "queue_public_correlation", "review_finding", "routing_defect_followup", "routing_run_context", "routing_run_settings", "run", "run_observation",
  "run_transition", "schema_migration", "secret",
  "session", "setting", "slot_lease", "stage_interval", "user", "wait_deadline",
];

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "app-db-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Query rows as plain objects (node:sqlite returns objects without a prototype). */
function rows(db: Db, sql: string): unknown[] {
  return db.prepare(sql).all().map((row) => ({ ...row }));
}

function schema(db: Db): unknown[] {
  return rows(db, "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
}

function healthy(db: Db): void {
  assert.deepEqual(rows(db, "PRAGMA integrity_check"), [{ integrity_check: "ok" }]);
  assert.deepEqual(rows(db, "PRAGMA foreign_key_check"), []);
  assert.equal((db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys, 1);
}

test("a fresh database is created by the migrations alone", (t) => {
  const file = join(tempDir(t), "app.db");
  const db = openDatabase(file, { now: () => 1000 });
  t.after(() => db.close());
  const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {
    name: string;
  }[]).map((row) => row.name);
  assert.deepEqual(tables, TABLES);
  assert.deepEqual(rows(db, "SELECT version, name, applied_at FROM schema_migration"), [
    { version: 1, name: "initial-schema", applied_at: 1000 },
    { version: 2, name: "task-source", applied_at: 1000 },
    { version: 3, name: "auth", applied_at: 1000 },
    { version: 4, name: "account-enabled", applied_at: 1000 },
    { version: 5, name: "engine-state", applied_at: 1000 },
    { version: 6, name: "blocked-entry-dependencies", applied_at: 1000 },
    { version: 7, name: "agent-reports", applied_at: 1000 },
    { version: 8, name: "settings-test-outbox", applied_at: 1000 },
    { version: 9, name: "engine-loop-owner", applied_at: 1000 },
    { version: 10, name: "label-delivery-review", applied_at: 1000 },
    { version: 11, name: "report-application-failure", applied_at: 1000 },
    { version: 12, name: "cancel-and-report-review", applied_at: 1000 },
    { version: 13, name: "report-application-attempts", applied_at: 1000 },
    { version: 14, name: "publication-waits", applied_at: 1000 },
    { version: 15, name: "host-health-time", applied_at: 1000 },
    { version: 16, name: "runtime-identity-state", applied_at: 1000 },
    { version: 17, name: "runtime-pairing", applied_at: 1000 },
    { version: 18, name: "review-publication", applied_at: 1000 },
    { version: 19, name: "gate-and-merge", applied_at: 1000 },
    { version: 20, name: "rest-merge-evidence", applied_at: 1000 },
    { version: 21, name: "wait-deadlines", applied_at: 1000 },
    { version: 22, name: "queue-public-correlation", applied_at: 1000 },
    { version: 23, name: "batch-forecast", applied_at: 1000 },
    { version: 24, name: "gate-triage", applied_at: 1000 },
    { version: 25, name: "routing-evidence", applied_at: 1000 },
    { version: 26, name: "production-queue", applied_at: 1000 },
  ]);
  assert.match(getInstallationId(db), /^[0-9a-f]{32}$/);
  assert.equal((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
  healthy(db);
});

test("the Settings test migration preserves queued actions and existing key metadata", (t) => {
  const file = join(tempDir(t), "app.db");
  const old = openDatabase(file, { migrations: MIGRATIONS.slice(0, 7) });
  old.exec(`INSERT INTO outbox (id, kind, dedupe_key, payload, created_at)
    VALUES (3, 'alert', 'legacy-action', '{}', 10);
    INSERT INTO secret (name, ciphertext, nonce, key_version, updated_at, created_at)
    VALUES ('existing', X'01', X'02', 1, 10, 10);`);
  old.close();

  const upgraded = openDatabase(file);
  t.after(() => upgraded.close());
  assert.equal(getOutbox(upgraded, 3)?.state, "pending");
  assert.equal(getOutbox(upgraded, 3)?.dedupe_key, "legacy-action");
  assert.equal(getSecretRevision(upgraded, "existing"), 1);
  assert.throws(() => upgraded.exec("DELETE FROM outbox WHERE id = 3"), /never deleted/);
  healthy(upgraded);
});

test("the routing migration leaves existing card and run evidence unknown", (t) => {
  const file = join(tempDir(t), "app.db");
  const previous = rawFixture(openDatabase(file, { migrations: MIGRATIONS.slice(0, 24) }));
  const before = rows(previous, "SELECT * FROM run ORDER BY id");
  previous.close();

  const upgraded = openDatabase(file);
  t.after(() => upgraded.close());
  assert.deepEqual(rows(upgraded, "SELECT * FROM run ORDER BY id"), before);
  assert.deepEqual(rows(upgraded, "SELECT DISTINCT task_type FROM card"), [{ task_type: null }]);
  assert.deepEqual(rows(upgraded, "SELECT DISTINCT source_merged_at FROM card"), [{ source_merged_at: null }]);
  assert.throws(() => openDatabase(file, { migrations: MIGRATIONS.slice(0, 24) }), /database has migration 25/);
  for (const table of ["routing_run_context", "routing_run_settings", "routing_defect_followup"]) {
    assert.deepEqual(rows(upgraded, `SELECT * FROM ${table}`), []);
  }
  healthy(upgraded);
});

test("the task source migration preserves existing cards and local links", (t) => {
  const file = join(tempDir(t), "app.db");
  const original = openDatabase(file, { migrations: MIGRATIONS.slice(0, 1) });
  const project = insertProject(original, { name: "one", repo: "acme/one" }, 1);
  const source_key = "1";
  const card = insertCard(original, {
    project_id: project, source_key, title: "First", url: "issue", external_url: "Ticket 9",
  }, 2, "test");
  original.close();

  const upgraded = openDatabase(file);
  t.after(() => upgraded.close());
  assert.equal(getProject(upgraded, project)?.task_cursor, null);
  assert.equal(getProject(upgraded, project)?.task_sync_revision, 0);
  assert.equal(getCard(upgraded, card)?.task_issue, null);
  assert.equal(getCard(upgraded, card)?.task_pull_request, null);
  assert.equal(getCard(upgraded, card)?.external_url, "Ticket 9");
  healthy(upgraded);
});

test("the engine state migration keeps the observation each run already consumed", (t) => {
  const file = join(tempDir(t), "app.db");
  const v4 = openDatabase(file, { migrations: MIGRATIONS.slice(0, 4) });
  rawFixture(v4);
  v4.exec("UPDATE run SET state = 'starting', started_at = 5 WHERE id = 1");
  v4.exec("UPDATE run SET state = 'running', last_observation_id = 'obs-A' WHERE id = 1");
  v4.close();

  const upgraded = openDatabase(file);
  t.after(() => upgraded.close());
  assert.deepEqual(listRunObservations(upgraded, 1), ["obs-A"]);
  updateRun(upgraded, 1, { last_observation_id: "obs-B" }, 10);
  assert.deepEqual(listRunObservations(upgraded, 1).sort(), ["obs-A", "obs-B"]);
  healthy(upgraded);
});

test("agent reports upgrade a database with the main branch's blocked dependency migration", (t) => {
  const file = join(tempDir(t), "app.db");
  const previous = openDatabase(file, {
    now: () => 1,
    migrations: [...MIGRATIONS.slice(0, 5), { version: 6, name: "blocked-entry-dependencies", sql: blockedEntryDependencies }],
  });
  rawFixture(previous);
  updateRun(previous, 1, { result: { summary: "Existing result" } });
  previous.exec(`
    INSERT INTO card_dependency (card_id, depends_on_card_id, created_at) VALUES (1, 2, 0);
    INSERT INTO needs_owner (card_id, kind, reason, cause_event_id, opened_at, created_at, dependency_ids)
      VALUES (1, 'blocked', 'test', 1, 0, 0, '[2]');
    INSERT INTO outbox (kind, dedupe_key, payload, created_at) VALUES ('alert', 'prior', '{}', 0);
  `);
  previous.close();

  const upgraded = openDatabase(file, { now: () => 2 });
  t.after(() => upgraded.close());
  assert.deepEqual(rows(upgraded, "SELECT version, name, applied_at FROM schema_migration WHERE version >= 6 ORDER BY version"), [
    { version: 6, name: "blocked-entry-dependencies", applied_at: 1 },
    { version: 7, name: "agent-reports", applied_at: 2 },
    { version: 8, name: "settings-test-outbox", applied_at: 2 },
    { version: 9, name: "engine-loop-owner", applied_at: 2 },
    { version: 10, name: "label-delivery-review", applied_at: 2 },
    { version: 11, name: "report-application-failure", applied_at: 2 },
    { version: 12, name: "cancel-and-report-review", applied_at: 2 },
    { version: 13, name: "report-application-attempts", applied_at: 2 },
    { version: 14, name: "publication-waits", applied_at: 2 },
    { version: 15, name: "host-health-time", applied_at: 2 },
    { version: 16, name: "runtime-identity-state", applied_at: 2 },
    { version: 17, name: "runtime-pairing", applied_at: 2 },
    { version: 18, name: "review-publication", applied_at: 2 },
    { version: 19, name: "gate-and-merge", applied_at: 2 },
    { version: 20, name: "rest-merge-evidence", applied_at: 2 },
    { version: 21, name: "wait-deadlines", applied_at: 2 },
    { version: 22, name: "queue-public-correlation", applied_at: 2 },
    { version: 23, name: "batch-forecast", applied_at: 2 },
    { version: 24, name: "gate-triage", applied_at: 2 },
    { version: 25, name: "routing-evidence", applied_at: 2 },
    { version: 26, name: "production-queue", applied_at: 2 },
  ]);
  assert.equal(getRun(upgraded, 1)?.result, JSON.stringify({ summary: "Existing result" }));
  assert.equal(getRun(upgraded, 1)?.report_applied_at, null);
  assert.deepEqual(rows(upgraded, "SELECT dedupe_key, state, lookup_attempts FROM outbox"), [
    { dedupe_key: "prior", state: "pending", lookup_attempts: 0 },
  ]);
  assert.deepEqual(rows(upgraded, "SELECT card_id, dependency_ids FROM needs_owner"), [{ card_id: 1, dependency_ids: "[2]" }]);
  assert.throws(() => upgraded.exec("UPDATE needs_owner SET card_id = 3"), /a blocked entry names dependencies of its own card/);
  healthy(upgraded);
});

test("review publication preserves existing outbox delivery state and its owner entry", (t) => {
  const file = join(tempDir(t), "app.db");
  const previous = openDatabase(file, { migrations: MIGRATIONS.slice(0, 17) });
  rawFixture(previous);
  previous.exec(`
    INSERT INTO outbox (id, kind, dedupe_key, payload, created_at, card_id, state, attempts, lookup_attempts, last_error)
      VALUES (17, 'label', 'prior-label', '{}', 5, 1, 'failed', 1, 4, 'lookup_unclear');
    INSERT INTO needs_owner (card_id, kind, reason, cause_event_id, opened_at, created_at, outbox_id)
      VALUES (1, 'label_delivery_unclear', 'test', 1, 5, 5, 17);
  `);
  previous.close();

  const upgraded = openDatabase(file);
  t.after(() => upgraded.close());
  assert.deepEqual(rows(upgraded, "SELECT id, state, attempts, lookup_attempts, last_error FROM outbox WHERE id = 17"), [
    { id: 17, state: "failed", attempts: 1, lookup_attempts: 4, last_error: "lookup_unclear" },
  ]);
  assert.deepEqual(rows(upgraded, "SELECT outbox_id FROM needs_owner WHERE kind = 'label_delivery_unclear'"), [{ outbox_id: 17 }]);
  assert.throws(() => upgraded.exec("DELETE FROM outbox WHERE id = 17"), /never deleted/);
  healthy(upgraded);
});

test("wait migration permits fresh label delivery review while keeping the resolved decision", (t) => {
  const file = join(tempDir(t), "app.db");
  const previous = openDatabase(file, { migrations: MIGRATIONS.slice(0, 20) });
  rawFixture(previous);
  previous.exec(`
    INSERT INTO outbox (id, kind, dedupe_key, payload, created_at, card_id, state)
      VALUES (17, 'label', 'prior-label', '{}', 5, 1, 'failed');
    INSERT INTO needs_owner (card_id, kind, reason, cause_event_id, opened_at, created_at, outbox_id, resolved_at, resolution)
      VALUES (1, 'label_delivery_unclear', 'Prior review', 1, 5, 5, 17, 6, 'acknowledge');
  `);
  previous.close();
  const upgraded = openDatabase(file);
  t.after(() => upgraded.close());
  upgraded.exec(`
    INSERT INTO event (at, kind, actor, card_id) VALUES (7, 'need.opened', 'engine', 1);
    INSERT INTO needs_owner (card_id, kind, reason, cause_event_id, opened_at, created_at, outbox_id)
      VALUES (1, 'label_delivery_unclear', 'Fresh review', last_insert_rowid(), 7, 7, 17);
  `);
  assert.deepEqual(rows(upgraded, "SELECT outbox_id, resolved_at FROM needs_owner ORDER BY id"), [
    { outbox_id: 17, resolved_at: 6 }, { outbox_id: 17, resolved_at: null },
  ]);
  healthy(upgraded);
});

test("gate and merge upgrades review publication without changing queued artifacts", (t) => {
  const file = join(tempDir(t), "app.db");
  const previous = openDatabase(file, { migrations: MIGRATIONS.slice(0, 18), now: () => 1 });
  rawFixture(previous);
  previous.exec(`
    INSERT INTO outbox (id, kind, dedupe_key, payload, state, attempts, lookup_attempts, run_id, card_id, created_at)
      VALUES (18, 'review_summary', 'summary', '{"pull":1}', 'pending', 0, 0, 1, 1, 1),
             (19, 'review_approval', 'approval', '{"pull":1}', 'unknown', 1, 2, 1, 1, 1);
  `);
  const publications = rows(previous, "SELECT * FROM outbox ORDER BY id");
  previous.close();

  const upgraded = openDatabase(file, { now: () => 2 });
  t.after(() => upgraded.close());
  assert.deepEqual(rows(upgraded, "SELECT version, name, applied_at FROM schema_migration WHERE version >= 18 ORDER BY version"), [
    { version: 18, name: "review-publication", applied_at: 1 },
    { version: 19, name: "gate-and-merge", applied_at: 2 },
    { version: 20, name: "rest-merge-evidence", applied_at: 2 },
    { version: 21, name: "wait-deadlines", applied_at: 2 },
    { version: 22, name: "queue-public-correlation", applied_at: 2 },
    { version: 23, name: "batch-forecast", applied_at: 2 },
    { version: 24, name: "gate-triage", applied_at: 2 },
    { version: 25, name: "routing-evidence", applied_at: 2 },
    { version: 26, name: "production-queue", applied_at: 2 },
  ]);
  assert.deepEqual(rows(upgraded, "SELECT * FROM outbox ORDER BY id"), publications);
  healthy(upgraded);
});

test("reopening applies nothing new, and a database from a newer or different app is refused", (t) => {
  const file = join(tempDir(t), "app.db");
  openDatabase(file, { now: () => 1 }).close();
  const again = openDatabase(file, { now: () => 2 });
  assert.deepEqual(rows(again, "SELECT version, applied_at FROM schema_migration"), MIGRATIONS.map(({ version }) => ({ version, applied_at: 1 })));
  again.close();

  const newer = [...MIGRATIONS, { version: MIGRATIONS.length + 1, name: "later", sql: "CREATE TABLE later (id INTEGER PRIMARY KEY) STRICT;" }];
  openDatabase(file, { migrations: newer }).close();
  assert.throws(() => openDatabase(file), /does not know; use a newer app/);
  assert.throws(() => openDatabase(file, { migrations: [{ ...MIGRATIONS[0]!, name: "other" }] }), /does not match/);
  assert.throws(() => openDatabase(file, { migrations: [...MIGRATIONS, { ...newer.at(-1)!, name: "renamed" }] }), /does not match/);
});

test("a failing migration leaves no trace", (t) => {
  const file = join(tempDir(t), "app.db");
  const broken = [...MIGRATIONS, { version: MIGRATIONS.length + 1, name: "broken", sql: "CREATE TABLE half (id INTEGER PRIMARY KEY); SELECT * FROM missing;" }];
  assert.throws(() => openDatabase(file, { migrations: broken }), /migration \d+ \(broken\) failed/);
  const db = openDatabase(file);
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'half'").get()?.n, 0);
  assert.deepEqual(rows(db, "SELECT version FROM schema_migration"), MIGRATIONS.map(({ version }) => ({ version })));
  assert.throws(() => openDatabase(":memory:", { migrations: [{ ...MIGRATIONS[0]!, version: 2 }] }), /count up from 1/);
});

function backupDir(directory: string, database: string): string {
  return join(directory, database + ".migration-backups");
}

function backups(directory: string, database: string): string[] {
  const location = backupDir(directory, database);
  return readdirSync(location).filter((name) => name.startsWith(`${database}.pre-migration-`) &&
    name.endsWith(".db") && !name.endsWith(".pending.db")).sort();
}

test("a pending upgrade keeps a private snapshot of the old schema and committed WAL data", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "app.db");
  const previous = MIGRATIONS.slice(0, 1);
  openDatabase(file, { migrations: previous }).close();
  const writer = new DatabaseSync(file);
  t.after(() => writer.close());
  writer.exec("PRAGMA wal_autocheckpoint = 0");
  insertProject(writer, { name: "before", repo: "example/before" }, 1);
  assert.ok(statSync(file + "-wal").size > 0);

  const existing = backups(dir, "app.db");
  openDatabase(file).close();
  const added = backups(dir, "app.db").filter((name) => !existing.includes(name));
  assert.equal(added.length, 1);
  assert.match(added[0]!, /pre-migration-\d{4}-\d{2}-\d{2}T.*Z-/);
  const snapshot = join(backupDir(dir, "app.db"), added[0]!);
  assert.equal(statSync(snapshot).mode & 0o777, 0o600);
  const restored = new DatabaseSync(snapshot, { readOnly: true });
  try {
    assert.deepEqual(rows(restored, "SELECT repo FROM project"), [{ repo: "example/before" }]);
    assert.deepEqual(rows(restored, "SELECT version FROM schema_migration"), [{ version: 1 }]);
    assert.deepEqual(rows(restored, "PRAGMA integrity_check"), [{ integrity_check: "ok" }]);
  } finally {
    restored.close();
  }
  const afterUpgrade = backups(dir, "app.db");
  openDatabase(file).close();
  assert.deepEqual(backups(dir, "app.db"), afterUpgrade);
});

test("migration snapshots retain the default three or the configured count for their own database", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "app.db");
  const unrelated = join(dir, "other.db");
  openDatabase(unrelated, { migrations: MIGRATIONS.slice(0, 1) }).close();
  const unrelatedBackups = backups(dir, "other.db");
  openDatabase(file, { migrations: MIGRATIONS.slice(0, 1) }).close();
  const manual = [
    "app.db.pre-migration-manual.db",
    `app.db.pre-migration-2000-01-01T00-00-00.000Z-${"a".repeat(36)}.db`,
    "app.db.pre-migration-2000-01-01T00-00-00.000Z-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.db",
  ];
  for (const name of manual) writeFileSync(join(backupDir(dir, "app.db"), name), "");
  const generated = () => backups(dir, "app.db").filter((name) => !manual.includes(name));
  for (let version = 2; version <= 4; version++) {
    openDatabase(file, { migrations: MIGRATIONS.slice(0, version) }).close();
  }
  assert.equal(generated().length, 3);
  openDatabase(file, { migrationBackupKeep: 1 }).close();
  assert.equal(generated().length, 1);
  const latest = new DatabaseSync(join(backupDir(dir, "app.db"), generated()[0]!), { readOnly: true });
  try {
    assert.deepEqual(rows(latest, "SELECT MAX(version) AS version FROM schema_migration"), [{ version: 4 }]);
  } finally {
    latest.close();
  }
  assert.deepEqual(backups(dir, "other.db"), unrelatedBackups);
  for (const name of manual) assert.ok(existsSync(join(backupDir(dir, "app.db"), name)), name);
});

test("startup reports and preserves manually named files in old staging directories", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "app.db");
  openDatabase(file).close();
  const [retained] = backups(dir, "app.db");
  assert.ok(retained);

  const linked = join(dir, ".migration-backup-Ab1234");
  mkdirSync(linked, 0o700);
  const legacyRetained = join(dir, retained);
  linkSync(join(backupDir(dir, "app.db"), retained), legacyRetained);
  linkSync(legacyRetained, join(linked, "snapshot.db"));
  writeFileSync(join(linked, "snapshot.db-wal"), "operator WAL");

  const partial = join(dir, ".migration-backup-app.db.Zt5678");
  mkdirSync(partial, 0o700);
  writeFileSync(join(partial, "snapshot.db"), "operator snapshot");

  const warn = t.mock.method(console, "warn", () => {});
  openDatabase(file).close();
  assert.ok(existsSync(legacyRetained));
  assert.ok(existsSync(join(linked, "snapshot.db")));
  assert.ok(existsSync(join(linked, "snapshot.db-wal")));
  assert.ok(existsSync(join(partial, "snapshot.db")));
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [
    ["Migration backup leftovers require operator review."],
  ]);
});

test("retention keeps filenames with impossible timestamps even when the limit is one", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "app.db");
  openDatabase(file, { migrations: MIGRATIONS.slice(0, 1) }).close();
  const manual = ["2000-99-01T00-00-00.000Z", "2001-02-29T00-00-00.000Z", "2000-01-01T24-00-00.000Z"]
    .map((stamp) => `app.db.pre-migration-${stamp}-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.db`);
  for (const name of manual) writeFileSync(join(backupDir(dir, "app.db"), name), "manual");
  openDatabase(file, { migrationBackupKeep: 1 }).close();
  const names = backups(dir, "app.db");
  for (const name of manual) assert.ok(names.includes(name), name);
  assert.equal(names.filter((name) => !manual.includes(name)).length, 1);
});

test("restart deletes only generated pending files in its own backup directory", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "app.db");
  openDatabase(file).close();
  const location = backupDir(dir, "app.db");
  const [retained] = backups(dir, "app.db");
  assert.ok(retained);
  const stem = retained.slice(0, -".db".length);
  const staged = [".pending.db", ".pending.db-journal", ".pending.db-wal", ".pending.db-shm"]
    .map((suffix) => stem + suffix);
  for (const name of staged) writeFileSync(join(location, name), "interrupted");

  const manual = ["snapshot.db", "snapshot.db-wal", stem + ".pending.db-notes", stem + ".pending.DB",
    "app.db.pre-migration-2001-02-29T00-00-00.000Z-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pending.db"];
  for (const name of manual) writeFileSync(join(location, name), "manual");
  const elsewhere = join(dir, staged[0]!);
  writeFileSync(elsewhere, "outside");

  const warn = t.mock.method(console, "warn", () => {});
  openDatabase(file).close();
  assert.deepEqual(readdirSync(location).sort(), [...manual, retained].sort());
  assert.ok(existsSync(elsewhere));
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [
    ["Migration backup leftovers require operator review."],
  ]);
});

test("directory sync failure stops migration before pruning any earlier snapshot", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "app.db");
  openDatabase(file, { migrations: MIGRATIONS.slice(0, 1) }).close();
  const [earlier] = backups(dir, "app.db");
  assert.ok(earlier);
  const sync = fs.fsyncSync;
  const failure = new Error("injected directory sync failure");
  let failOnDirectorySync = 1;
  let directorySyncs = 0;
  const mock = t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (!fstatSync(fd).isDirectory()) return sync(fd);
    const names = backups(dir, "app.db");
    assert.equal(names.length, 2, "the new snapshot must be linked before syncing");
    assert.ok(names.includes(earlier), "the earlier snapshot must survive until syncing succeeds");
    if (++directorySyncs === failOnDirectorySync) throw failure;
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    for (failOnDirectorySync of [1, 2]) {
      directorySyncs = 0;
      assert.throws(() => openDatabase(file, { migrationBackupKeep: 1 }), {
        message: /pre-migration database backup failed/,
        cause: failure,
      });
      assert.deepEqual(readdirSync(backupDir(dir, "app.db")), [earlier]);
    }
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  const unchanged = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(rows(unchanged, "SELECT version FROM schema_migration"), [{ version: 1 }]);
    assert.ok(existsSync(join(backupDir(dir, "app.db"), earlier)));
  } finally {
    unchanged.close();
  }
});

test("a second prune deletion failure preserves the new snapshot and allows migration", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "app.db");
  openDatabase(file, { migrations: MIGRATIONS.slice(0, 1) }).close();
  openDatabase(file, { migrations: MIGRATIONS.slice(0, 2) }).close();
  const previous = backups(dir, "app.db");
  assert.equal(previous.length, 2);
  const location = backupDir(dir, "app.db");
  const olderPaths = previous.map((name) => join(location, name));
  const attempted: string[] = [];
  const unlink = fs.unlinkSync;
  const warn = t.mock.method(console, "warn", () => {});
  const mock = t.mock.method(fs, "unlinkSync", (path: Parameters<typeof unlink>[0]) => {
    if (typeof path === "string" && olderPaths.includes(path)) {
      attempted.push(path);
      if (attempted.length === 2) throw Object.assign(new Error("injected prune failure"), { code: "EIO" });
    }
    unlink(path);
  });
  syncBuiltinESMExports();
  try {
    const migrated = openDatabase(file, { migrationBackupKeep: 1 });
    try {
      assert.deepEqual(rows(migrated, "SELECT version FROM schema_migration"),
        MIGRATIONS.map(({ version }) => ({ version })));
    } finally {
      migrated.close();
    }
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }

  assert.deepEqual(attempted, olderPaths);
  assert.equal(existsSync(olderPaths[0]!), false);
  assert.ok(existsSync(olderPaths[1]!));
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [
    ["Migration backup retention could not be enforced."],
  ]);
  const added = backups(dir, "app.db").filter((name) => !previous.includes(name));
  assert.equal(added.length, 1);
  const snapshot = new DatabaseSync(join(location, added[0]!), { readOnly: true });
  try {
    assert.deepEqual(rows(snapshot, "SELECT MAX(version) AS version FROM schema_migration"), [{ version: 2 }]);
  } finally {
    snapshot.close();
  }
});

test("a snapshot write failure refuses the upgrade and leaves the existing database intact", (t) => {
  const dir = tempDir(t);
  // The database and backup directory names fit, but the timestamped filename does not.
  const file = join(dir, "a".repeat(215) + ".db");
  const existing = new DatabaseSync(file);
  existing.exec("CREATE TABLE retained (value TEXT); INSERT INTO retained VALUES ('before')");
  existing.close();

  assert.throws(() => openDatabase(file), /pre-migration database backup failed/);
  const unchanged = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(rows(unchanged, "SELECT value FROM retained"), [{ value: "before" }]);
    assert.deepEqual(rows(unchanged, "SELECT name FROM sqlite_schema"), [{ name: "retained" }]);
  } finally {
    unchanged.close();
  }
  assert.deepEqual(readdirSync(backupDir(dir, "a".repeat(215) + ".db")), []);
});

test("a later migration failure rolls back the whole upgrade and keeps the pre-upgrade snapshot", (t) => {
  const dir = tempDir(t);
  const file = join(dir, "app.db");
  const previous = MIGRATIONS.slice(0, 1);
  openDatabase(file, { migrations: previous }).close();
  const existing = backups(dir, "app.db");

  assert.throws(() => openDatabase(file, { migrations: [
    ...MIGRATIONS.slice(0, 2), { version: 3, name: "broken", sql: "SELECT * FROM missing" },
  ] }), /migration 3 \(broken\) failed/);
  const unchanged = new DatabaseSync(file, { readOnly: true });
  try {
    assert.deepEqual(rows(unchanged, "SELECT version FROM schema_migration"), [{ version: 1 }]);
  } finally {
    unchanged.close();
  }
  assert.equal(backups(dir, "app.db").filter((name) => !existing.includes(name)).length, 1);
});

test("concurrent opens of a new database apply each migration once", async (t) => {
  const dir = tempDir(t);
  for (let round = 0; round < 6; round++) {
    const file = join(dir, `concurrent-${round}.db`);
    const signal = new SharedArrayBuffer(4);
    const workers = Array.from({ length: 4 }, () =>
      new Worker(new URL("./support/open-worker.ts", import.meta.url), { workerData: { file, signal } }),
    );
    const results = workers.map(
      (worker) =>
        new Promise<{ ok: boolean; error?: string }>((resolve, reject) => {
          worker.on("message", (message: { ready?: boolean; ok: boolean; error?: string }) => {
            if (message.ready !== true) resolve(message);
          });
          worker.on("error", reject);
        }),
    );
    await Promise.all(workers.map((worker) => new Promise((resolve) => worker.once("message", resolve))));
    const flag = new Int32Array(signal);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    const outcomes = await Promise.all(results);
    await Promise.all(workers.map((worker) => worker.terminate()));
    assert.deepEqual(outcomes.filter((o) => !o.ok), [], `round ${round}`);
    assert.equal(backups(dir, `concurrent-${round}.db`).length, 1);
    const db = openDatabase(file);
    assert.deepEqual(rows(db, "SELECT version FROM schema_migration"), MIGRATIONS.map(({ version }) => ({ version })));
    db.close();
  }
});

test("a migration may rebuild a referenced table, and broken references roll it back", (t) => {
  const file = join(tempDir(t), "app.db");
  const db = openDatabase(file);
  const project = insertProject(db, { name: "one", repo: "acme/one" }, 1);
  insertCard(db, { project_id: project, source_key: "1", title: "First", url: "https://github.com/acme/one/issues/1" }, 2, "test");
  db.close();
  // The SQLite table-rebuild procedure: new table, copy, drop, rename, then the guards again.
  const rebuild = (name: string, copy: string) => ({
    version: MIGRATIONS.length + 1,
    name,
    sql: `
      CREATE TABLE project_new (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, repo TEXT NOT NULL UNIQUE,
        default_branch TEXT NOT NULL DEFAULT 'main', enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        task_cursor TEXT CHECK (task_cursor IS NULL OR json_valid(task_cursor)),
        task_sync_revision INTEGER NOT NULL DEFAULT 0 CHECK (task_sync_revision >= 0),
        archived_at INTEGER, created_at INTEGER NOT NULL
      ) STRICT;
      ${copy}
      DROP TABLE project;
      ALTER TABLE project_new RENAME TO project;
      CREATE TRIGGER project_no_delete BEFORE DELETE ON project
      BEGIN SELECT RAISE(ABORT, 'project: rows are never deleted or replaced'); END;
    `,
  });
  const copyRows = "INSERT INTO project_new (id, name, repo, default_branch, enabled, created_at) SELECT id, name, repo, default_branch, enabled, created_at FROM project;";

  // Without the copy the cards point at nothing: the check before commit refuses and nothing changes.
  assert.throws(() => openDatabase(file, { migrations: [...MIGRATIONS, rebuild("lose-projects", "")] }), (error: Error) => {
    assert.equal(error.message, `migration ${MIGRATIONS.length + 1} (lose-projects) failed`);
    assert.match(String((error.cause as Error).message), /broken foreign key/);
    return true;
  });
  const unchanged = openDatabase(file);
  assert.deepEqual(rows(unchanged, "SELECT version FROM schema_migration"), MIGRATIONS.map(({ version }) => ({ version })));
  assert.equal(rows(unchanged, "SELECT id FROM project").length, 1);
  assert.equal((unchanged.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys, 1);
  unchanged.close();

  const migrated = openDatabase(file, { migrations: [...MIGRATIONS, rebuild("add-archived-at", copyRows)] });
  t.after(() => migrated.close());
  assert.deepEqual(rows(migrated, "SELECT version FROM schema_migration"), [...MIGRATIONS, rebuild("add-archived-at", copyRows)].map(({ version }) => ({ version })));
  assert.deepEqual(rows(migrated, "SELECT p.name, p.archived_at FROM card c JOIN project p ON p.id = c.project_id"), [
    { name: "one", archived_at: null },
  ]);
  healthy(migrated);
  assert.throws(() => migrated.exec("INSERT INTO card (project_id, source_key, title, url, stage_since, created_at) VALUES (99, '2', 'x', 'u', 0, 0)"), /FOREIGN KEY/);
});

test("the database is created again from an exported copy", (t) => {
  const dir = tempDir(t);
  const db = openDatabase(join(dir, "app.db"));
  const project = insertProject(db, { name: "one", repo: "acme/one" }, 1);
  insertCard(db, { project_id: project, source_key: "1", title: "First", url: "https://github.com/acme/one/issues/1" }, 2, "test");
  exportDatabase(db, join(dir, "copy.db"));
  assert.throws(() => exportDatabase(db, join(dir, "copy.db")), /exists|output file/);
  const copy = openDatabase(join(dir, "copy.db"), { now: () => 99 });
  t.after(() => {
    db.close();
    copy.close();
  });
  assert.deepEqual(schema(copy), schema(db));
  assert.deepEqual(schema(copy), schema(openDatabase(":memory:")));
  for (const table of TABLES) {
    assert.deepEqual(rows(copy, `SELECT * FROM ${table} ORDER BY 1`), rows(db, `SELECT * FROM ${table} ORDER BY 1`), table);
  }
  assert.equal(getInstallationId(copy), getInstallationId(db));
  healthy(copy);
  // The copy keeps its rules.
  assert.throws(() => copy.exec("DELETE FROM event"), /never deleted/);
});

test("opening the migrated database uses less than 5 ms of CPU time", (t) => {
  const file = join(tempDir(t), "app.db");
  openDatabase(file).close();
  const samples: number[] = [];
  for (let i = 0; i < 60; i++) {
    const start = process.cpuUsage();
    const db = openDatabase(file);
    const { user, system } = process.cpuUsage(start);
    samples.push((user + system) / 1_000);
    db.close();
  }
  const measured = samples.slice(10).sort((a, b) => a - b);
  const median = measured[Math.floor(measured.length / 2)] ?? Infinity;
  const worst = measured[measured.length - 1] ?? Infinity;
  t.diagnostic(`open of migrated database CPU time: median ${median.toFixed(3)} ms, worst ${worst.toFixed(3)} ms (${process.version})`);
  assert.ok(median < 5, `median open time ${median} ms`);
});
