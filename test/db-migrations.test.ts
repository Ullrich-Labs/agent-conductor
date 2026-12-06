// Acceptance checks 1 and 5: the migrations alone create the database, an exported copy opens as the same
// database, and opening a migrated database is fast.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  MIGRATIONS,
  exportDatabase,
  getInstallationId,
  insertCard,
  insertProject,
  openDatabase,
  type Db,
} from "../src/db/index.ts";

const TABLES = [
  "audit", "batch", "batch_card", "card", "card_dependency", "event", "host", "host_slot", "needs_owner",
  "outbox", "owner_action", "project", "review_finding", "run", "run_transition", "schema_migration", "secret",
  "setting", "slot_lease", "stage_interval", "user",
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
  ]);
  assert.match(getInstallationId(db), /^[0-9a-f]{32}$/);
  assert.equal((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
  healthy(db);
});

test("reopening applies nothing new, and a database from a newer or different app is refused", (t) => {
  const file = join(tempDir(t), "app.db");
  openDatabase(file, { now: () => 1 }).close();
  const again = openDatabase(file, { now: () => 2 });
  assert.deepEqual(rows(again, "SELECT version, applied_at FROM schema_migration"), [{ version: 1, applied_at: 1 }]);
  again.close();

  const newer = [...MIGRATIONS, { version: 2, name: "later", sql: "CREATE TABLE later (id INTEGER PRIMARY KEY) STRICT;" }];
  openDatabase(file, { migrations: newer }).close();
  assert.throws(() => openDatabase(file), /does not know; use a newer app/);
  assert.throws(() => openDatabase(file, { migrations: [{ ...MIGRATIONS[0]!, name: "other" }] }), /does not match/);
  assert.throws(() => openDatabase(file, { migrations: [...newer.slice(0, 1), { ...newer[1]!, name: "renamed" }] }), /does not match/);
});

test("a failing migration leaves no trace", (t) => {
  const file = join(tempDir(t), "app.db");
  const broken = [...MIGRATIONS, { version: 2, name: "broken", sql: "CREATE TABLE half (id INTEGER PRIMARY KEY); SELECT * FROM missing;" }];
  assert.throws(() => openDatabase(file, { migrations: broken }), /migration 2 \(broken\) failed/);
  const db = openDatabase(file);
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'half'").get()?.n, 0);
  assert.deepEqual(rows(db, "SELECT version FROM schema_migration"), [{ version: 1 }]);
  assert.throws(() => openDatabase(":memory:", { migrations: [{ ...MIGRATIONS[0]!, version: 2 }] }), /count up from 1/);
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
  assert.throws(() => copy.exec("DELETE FROM event"), /append-only/);
});

test("opening the migrated database takes less than 5 ms", (t) => {
  const file = join(tempDir(t), "app.db");
  openDatabase(file).close();
  const samples: number[] = [];
  for (let i = 0; i < 60; i++) {
    const start = process.hrtime.bigint();
    const db = openDatabase(file);
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
    db.close();
  }
  const measured = samples.slice(10).sort((a, b) => a - b);
  const median = measured[Math.floor(measured.length / 2)] ?? Infinity;
  const worst = measured[measured.length - 1] ?? Infinity;
  t.diagnostic(`open of migrated database: median ${median.toFixed(3)} ms, worst ${worst.toFixed(3)} ms (${process.version})`);
  assert.ok(median < 5, `median open time ${median} ms`);
});
