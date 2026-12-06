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
    // REPLACE deletes conflicting rows; with recursive triggers on, those deletes meet the delete guards.
    db.exec("PRAGMA recursive_triggers = ON");
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (file !== ":memory:" && file !== "") {
      enableWal(db);
      db.exec("PRAGMA synchronous = NORMAL");
    }
    migrate(db, options.migrations ?? MIGRATIONS, options.now ?? Date.now);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const BUSY_TIMEOUT_MS = 5000;

/**
 * Switches a file database to WAL. While several connections create the same new file, the switch can report
 * "database is locked" without waiting for the busy timeout, so it is retried here until that timeout.
 */
function enableWal(db: Db): void {
  const giveUp = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      const { journal_mode: mode } = db.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode: string };
      if (mode !== "wal") throw new Error(`could not switch the database to WAL (journal mode ${mode})`);
      return;
    } catch (error) {
      if (!isBusy(error) || Date.now() > giveUp) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: unknown }).errcode;
  return typeof code === "number" && (code & 0xff) === 5; // SQLITE_BUSY and its extended codes
}

/**
 * Writes a consistent copy of the open database to a new file (VACUUM INTO). The target must not exist.
 * The copy opens with openDatabase like the original.
 */
export function exportDatabase(db: Db, target: string): void {
  db.prepare("VACUUM INTO ?").run(target);
}

/** A callback result that is not a promise: a transaction ends when its callback returns. */
export type Synchronous<T> = T extends PromiseLike<unknown> ? never : T;

/**
 * Runs fn in one transaction and returns its result. Nested calls use savepoints, so a caller can group several
 * data-access calls into one transaction. Any error rolls back the innermost level and is re-thrown.
 *
 * fn must be synchronous. A transaction cannot span an await: writes after it would land outside the
 * transaction. The type refuses an async callback, and at run time a returned promise rolls back and throws.
 */
export function transaction<T>(db: Db, fn: () => Synchronous<T>): Synchronous<T> {
  const nested = db.isTransaction;
  const name = `sp_${++savepointCounter}`;
  db.exec(nested ? `SAVEPOINT ${name}` : "BEGIN IMMEDIATE");
  try {
    const result = fn();
    if (isThenable(result)) {
      // Keep the rejection from going unhandled; the caller gets the TypeError below instead.
      Promise.resolve(result).catch(() => undefined);
      throw new TypeError("transaction callback returned a promise; it must be synchronous");
    }
    db.exec(nested ? `RELEASE ${name}` : "COMMIT");
    return result;
  } catch (error) {
    if (nested) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
    } else if (db.isTransaction) {
      db.exec("ROLLBACK");
    }
    throw error;
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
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
