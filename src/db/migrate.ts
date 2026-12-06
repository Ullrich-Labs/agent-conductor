import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migrations/index.ts";

export interface AppliedMigration {
  version: number;
  name: string;
  applied_at: number;
}

/**
 * Applies pending migrations in order, each in its own transaction, and records them in schema_migration.
 * Refuses a database that is newer than this app or whose recorded migrations differ from the known list.
 */
export function migrate(db: DatabaseSync, migrations: readonly Migration[], now: () => number): void {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) throw new Error(`migration versions must count up from 1 without gaps`);
  });
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migration (
    version    INTEGER PRIMARY KEY,
    name       TEXT    NOT NULL,
    applied_at INTEGER NOT NULL
  ) STRICT`);
  const applied = db
    .prepare("SELECT version, name, applied_at FROM schema_migration ORDER BY version")
    .all() as unknown as AppliedMigration[];
  applied.forEach((row, index) => {
    const known = migrations[index];
    if (known === undefined) {
      throw new Error(`database has migration ${row.version}, which this app does not know; use a newer app`);
    }
    if (row.version !== known.version || row.name !== known.name) {
      throw new Error(`database migration ${row.version} (${row.name}) does not match ${known.version} (${known.name})`);
    }
  });
  const record = db.prepare("INSERT INTO schema_migration (version, name, applied_at) VALUES (?, ?, ?)");
  for (const migration of migrations.slice(applied.length)) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      record.run(migration.version, migration.name, now());
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw new Error(`migration ${migration.version} (${migration.name}) failed`, { cause: error });
    }
  }
}
