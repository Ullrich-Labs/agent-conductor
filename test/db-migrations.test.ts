// Acceptance checks 1 and 5: the migrations alone create the database, an exported copy opens as the same
// database, and opening a migrated database is fast.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  "audit", "batch", "batch_card", "card", "card_dependency", "engine_loop_owner", "event", "host", "host_slot", "needs_owner",
  "outbox", "owner_action", "project", "review_finding", "run", "run_observation", "run_transition", "schema_migration", "secret",
  "session", "setting", "slot_lease", "stage_interval", "user",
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
