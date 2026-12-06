import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migrations/index.ts";

export interface AppliedMigration {
  version: number;
  name: string;
  applied_at: number;
}

/**
 * Applies pending migrations in order and records them in schema_migration.
 *
 * Procedure for each migration (the SQLite procedure for schema changes, so a migration may rebuild a table):
 * 1. Turn foreign keys off. The setting cannot change inside a transaction, so this happens before BEGIN.
 * 2. BEGIN IMMEDIATE, then read the applied versions again. Another connection may have migrated meanwhile; the
 *    write lock makes the read and the change one step.
 * 3. Run the migration, record it, and run PRAGMA foreign_key_check. Any broken reference rolls everything back.
 * 4. COMMIT, then turn foreign keys on again (also after a failure).
 *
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
  // Fast path for the usual open: everything is applied already.
  if (checkApplied(db, migrations) === migrations.length) return;

  const record = db.prepare("INSERT INTO schema_migration (version, name, applied_at) VALUES (?, ?, ?)");
  for (;;) {
    db.exec("PRAGMA foreign_keys = OFF");
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const next = migrations[checkApplied(db, migrations)];
        if (next === undefined) {
          db.exec("COMMIT");
          return;
        }
        try {
          db.exec(next.sql);
          record.run(next.version, next.name, now());
          const broken = db.prepare("PRAGMA foreign_key_check").all();
          if (broken.length > 0) throw new Error(`${broken.length} broken foreign key reference(s)`);
        } catch (error) {
          throw new Error(`migration ${next.version} (${next.name}) failed`, { cause: error });
        }
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.exec("PRAGMA foreign_keys = ON");
    }
  }
}

/** Checks the recorded migrations against the known list and returns how many are applied. */
function checkApplied(db: DatabaseSync, migrations: readonly Migration[]): number {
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
  return applied.length;
}
