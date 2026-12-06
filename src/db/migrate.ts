import type { DatabaseSync } from "node:sqlite";
import type { Migration } from "./migrations/index.ts";

export interface AppliedMigration {
  version: number;
  name: string;
  applied_at: number;
}

/**
 * Applies pending migrations and records them in schema_migration. The write lock covers the
 * backup and the whole upgrade, so another starter cannot change the schema between them.
 * Foreign keys are disabled for table rebuilds and checked after each migration.
 */
export function migrate(
  db: DatabaseSync, migrations: readonly Migration[], now: () => number, beforeUpgrade?: () => void,
): void {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) throw new Error("migration versions must count up from 1 without gaps");
  });
  if (checkApplied(db, migrations) === migrations.length) return;

  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    const applied = checkApplied(db, migrations);
    if (applied < migrations.length) {
      beforeUpgrade?.();
      db.exec(`CREATE TABLE IF NOT EXISTS schema_migration (
        version    INTEGER PRIMARY KEY,
        name       TEXT    NOT NULL,
        applied_at INTEGER NOT NULL
      ) STRICT`);
      const record = db.prepare("INSERT INTO schema_migration (version, name, applied_at) VALUES (?, ?, ?)");
      for (const next of migrations.slice(applied)) {
        try {
          db.exec(next.sql);
          record.run(next.version, next.name, now());
          const broken = db.prepare("PRAGMA foreign_key_check").all();
          if (broken.length > 0) throw new Error(`${broken.length} broken foreign key reference(s)`);
        } catch (error) {
          throw new Error(`migration ${next.version} (${next.name}) failed`, { cause: error });
        }
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

/** Checks the recorded migrations against the known list and returns how many are applied. */
function checkApplied(db: DatabaseSync, migrations: readonly Migration[]): number {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migration'").get() === undefined) {
    return 0;
  }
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
