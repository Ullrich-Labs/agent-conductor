import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { migrate } from "./migrate.ts";
import { MIGRATIONS, type Migration } from "./migrations/index.ts";

export type Db = DatabaseSync;
export type Params = Record<string, SQLInputValue>;

export interface OpenOptions {
  /** Migrations to apply. Tests use this to check the runner; the app uses the default. */
  readonly migrations?: readonly Migration[];
  /** Clock for the applied-at time of migrations. */
  readonly now?: () => number;
}

/**
 * Opens (and creates if needed) the database file, sets the connection rules and applies pending migrations.
 * Use ":memory:" for a private in-memory database.
 */
export function openDatabase(file: string, options: OpenOptions = {}): Db {
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    if (file !== ":memory:" && file !== "") {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
    }
    migrate(db, options.migrations ?? MIGRATIONS, options.now ?? Date.now);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Writes a consistent copy of the open database to a new file (VACUUM INTO). The target must not exist.
 * The copy opens with openDatabase like the original.
 */
export function exportDatabase(db: Db, target: string): void {
  db.prepare("VACUUM INTO ?").run(target);
}

/**
 * Runs fn in one transaction and returns its result. Nested calls use savepoints, so a caller can group several
 * data-access calls into one transaction. Any error rolls back the innermost level and is re-thrown.
 */
export function transaction<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) {
    const name = `sp_${++savepointCounter}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw error;
    }
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

let savepointCounter = 0;

const statementCache = new WeakMap<Db, Map<string, StatementSync>>();

/** Returns a prepared statement for sql, prepared once per connection. */
export function statement(db: Db, sql: string): StatementSync {
  let cache = statementCache.get(db);
  if (cache === undefined) {
    cache = new Map();
    statementCache.set(db, cache);
  }
  let prepared = cache.get(sql);
  if (prepared === undefined) {
    prepared = db.prepare(sql);
    cache.set(sql, prepared);
  }
  return prepared;
}

/** First row of a query, typed by the caller, or undefined. */
export function one<T>(db: Db, sql: string, params: Params = {}): T | undefined {
  return statement(db, sql).get(params) as T | undefined;
}

/** All rows of a query, typed by the caller. */
export function all<T>(db: Db, sql: string, params: Params = {}): T[] {
  return statement(db, sql).all(params) as T[];
}

/** Runs a write and returns the new row id. */
export function insert(db: Db, sql: string, params: Params = {}): number {
  return Number(statement(db, sql).run(params).lastInsertRowid);
}

/** Runs a write and returns the number of changed rows. */
export function run(db: Db, sql: string, params: Params = {}): number {
  return Number(statement(db, sql).run(params).changes);
}

/** Stores a value in a JSON column. undefined becomes NULL. */
export function json(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}
