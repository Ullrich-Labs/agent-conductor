import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  closeSync, fchmodSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { types } from "node:util";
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
  /** Number of pre-migration snapshots to keep beside a file database. */
  readonly migrationBackupKeep?: number;
}

/**
 * Opens (and creates if needed) the database file, sets the connection rules and applies pending migrations.
 * Use ":memory:" for a private in-memory database. The returned connection refuses SQL from code that runs on
 * after its transaction() ended (see there).
 */
export function openDatabase(file: string, options: OpenOptions = {}): Db {
  const onDisk = file !== ":memory:" && file !== "";
  const keep = options.migrationBackupKeep ?? 3;
  if (!Number.isSafeInteger(keep) || keep < 1) {
    throw new MigrationBackupError("Migration backup retention must be a positive integer.");
  }
  const backupFile = onDisk ? resolve(file) : null;
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
  try {
    db.exec("PRAGMA foreign_keys = ON");
    // REPLACE deletes conflicting rows; with recursive triggers on, those deletes meet the delete guards.
    db.exec("PRAGMA recursive_triggers = ON");
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (backupFile !== null) {
      enableWal(db);
      // An outbox claim must survive loss of power before its outside action is sent.
      db.exec("PRAGMA synchronous = FULL");
      reclaimInterruptedBackups(db, backupFile);
    }
    migrate(db, options.migrations ?? MIGRATIONS, options.now ?? Date.now,
      backupFile === null ? undefined : () => backupBeforeMigration(backupFile, keep));
    return guarded(db);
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
 * Writes a consistent copy of the open database to a new or empty file (VACUUM INTO).
 * The copy opens with openDatabase like the original.
 */
export function exportDatabase(db: Db, target: string): void {
  db.prepare("VACUUM INTO ?").run(target);
}

export class MigrationBackupError extends Error {}

const BACKUP_SUFFIX = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(\.db|\.pending\.db(?:-journal|-wal|-shm)?)$/;
const BACKUP_LEFTOVERS = "Migration backup leftovers require operator review.";

function backupDirectory(file: string): string {
  return `${file}.migration-backups`;
}

function backupPrefix(file: string): string {
  return `${basename(file)}.pre-migration-`;
}

function backupKind(file: string, name: string): "retained" | "pending" | null {
  const prefix = backupPrefix(file);
  if (!name.startsWith(prefix)) return null;
  const match = BACKUP_SUFFIX.exec(name.slice(prefix.length));
  if (match === null || match[0].length !== name.length - prefix.length) return null;
  const iso = match[1]!.replace(/T(\d{2})-(\d{2})-/, "T$1:$2:");
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== iso) return null;
  return match[2] === ".db" ? "retained" : "pending";
}

function backupEntries(file: string) {
  const directory = backupDirectory(file);
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (stat === undefined) return [];
  if (!stat.isDirectory()) throw new Error("The migration backup path must be a directory.");
  return readdirSync(directory, { withFileTypes: true });
}

function reclaimInterruptedBackups(db: Db, file: string): void {
  try {
    const entries = backupEntries(file);
    const legacyStaging = readdirSync(dirname(file), { withFileTypes: true })
      .some((entry) => entry.isDirectory() && entry.name.startsWith(".migration-backup-"));
    if (legacyStaging || entries.some((entry) => !entry.isFile() || backupKind(file, entry.name) === null)) {
      console.warn(BACKUP_LEFTOVERS);
    }

    const isPending = (entry: (typeof entries)[number]) => entry.isFile() && backupKind(file, entry.name) === "pending";
    if (entries.some(isPending)) {
      // A started migration can still be writing a snapshot. List pending files
      // again after taking the write lock it uses.
      transaction(db, () => {
        for (const entry of backupEntries(file).filter(isPending)) {
          unlinkSync(join(backupDirectory(file), entry.name));
        }
      });
    }
  } catch (error) {
    throw new MigrationBackupError("Interrupted database backup cleanup failed. Check the database directory.", { cause: error });
  }
}

function syncDirectory(directory: string): void {
  const fd = openSync(directory, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function removeAttemptFile(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    console.warn(BACKUP_LEFTOVERS);
  }
}

function backupBeforeMigration(file: string, keep: number): void {
  const directory = backupDirectory(file);
  const timestamp = new Date().toISOString().replaceAll(":", "-");
  const stem = `${backupPrefix(file)}${timestamp}-${randomUUID()}`;
  const staged = join(directory, stem + ".pending.db");
  const snapshotName = stem + ".db";
  const snapshot = join(directory, snapshotName);
  let stagedCreated = false;
  let snapshotLinked = false;
  try {
    const existing = lstatSync(directory, { throwIfNoEntry: false });
    if (existing === undefined) {
      mkdirSync(directory, { mode: 0o700 });
    } else if (!existing.isDirectory()) {
      throw new Error("The migration backup path must be a directory.");
    }
    // VACUUM cannot run inside the migration transaction. WAL lets this reader see
    // the committed database while the other connection holds the migration write lock.
    const source = new DatabaseSync(file, { readOnly: true });
    try {
      const fd = openSync(staged, "wx", 0o600);
      stagedCreated = true;
      try {
        fchmodSync(fd, 0o600);
        exportDatabase(source, staged);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } finally {
      source.close();
    }
    linkSync(staged, snapshot);
    snapshotLinked = true;
    // Persist both the snapshot link and its containing directory before pruning or migrating.
    syncDirectory(directory);
    syncDirectory(dirname(file));
  } catch (error) {
    if (snapshotLinked) removeAttemptFile(snapshot);
    throw new MigrationBackupError(
      "The pre-migration database backup failed. Check the database directory permissions and available space.",
      { cause: error },
    );
  } finally {
    if (stagedCreated) removeAttemptFile(staged);
  }

  try {
    const previous = backupEntries(file)
      .filter((entry) => entry.isFile() && entry.name !== snapshotName && backupKind(file, entry.name) === "retained")
      .map((entry) => entry.name).sort();
    for (const name of previous.slice(0, Math.max(0, previous.length - keep + 1))) {
      unlinkSync(join(directory, name));
    }
  } catch {
    console.warn("Migration backup retention could not be enforced.");
  }
}

/** A callback result that is not a promise: a transaction ends when its callback returns. */
export type Synchronous<T> = T extends PromiseLike<unknown> ? never : T;

type PrepareCommit = () => () => void;
const commitObservers = new WeakMap<Db, PrepareCommit>();

/** Build a publication inside the outer write transaction and deliver it only after COMMIT. */
export function observeCommits(db: Db, prepare: PrepareCommit): () => void {
  if (db.isTransaction || commitObservers.has(db)) throw new Error("A commit observer is already active.");
  commitObservers.set(db, prepare);
  return () => { commitObservers.delete(db); };
}

/** SQLite enforces read-only access, including writes attempted through an existing prepared statement. */
export function readTransaction<T>(db: Db, fn: () => Synchronous<T>): Synchronous<T> {
  const wasReadOnly = db.prepare("PRAGMA query_only").get()?.query_only === 1;
  db.exec("PRAGMA query_only = ON");
  try {
    return inTransaction<T>(db, () => {
      // Also refuse a write if an internal caller changed the pragma within the callback.
      const before = one<{ count: number }>(db, "SELECT total_changes() AS count")!.count;
      const result = fn();
      if (before !== one<{ count: number }>(db, "SELECT total_changes() AS count")!.count) {
        throw new Error("A read transaction attempted a write.");
      }
      return result;
    }, false);
  } finally {
    db.exec(wasReadOnly ? "PRAGMA query_only = ON" : "PRAGMA query_only = OFF");
  }
}

/**
 * Runs fn in one transaction and returns its result. Nested calls use savepoints, so a caller can group several
 * data-access calls into one transaction. Any error rolls back the innermost level and is re-thrown.
 *
 * fn must be synchronous. A transaction cannot span an await: writes after it would land outside the
 * transaction. The type refuses an async callback, and at run time a returned promise rolls back and throws.
 * fn runs in a scope that ends with the transaction. Code started inside fn that runs on afterwards (after an
 * await, or in a timer) gets an error for any SQL on a connection from openDatabase, so it cannot write
 * outside the transaction.
 */
export function transaction<T>(db: Db, fn: () => Synchronous<T>): Synchronous<T> {
  return inTransaction(db, fn, true);
}

function inTransaction<T>(db: Db, fn: () => Synchronous<T>, write: boolean): Synchronous<T> {
  const nested = db.isTransaction;
  const name = `sp_${++savepointCounter}`;
  db.exec(nested ? `SAVEPOINT ${name}` : write ? "BEGIN IMMEDIATE" : "BEGIN");
  let publish: (() => void) | undefined;
  let result: Synchronous<T>;
  try {
    const scope: Scope = { ended: false };
    try {
      result = scopes.run(scope, fn);
    } finally {
      scope.ended = true;
    }
    if (isThenable(result)) {
      // The result's own then() is never called: it could run code outside the scope.
      silenceNativeRejection(result);
      throw new TypeError("transaction callback returned a promise; it must be synchronous");
    }
    if (!nested && write) publish = commitObservers.get(db)?.();
    db.exec(nested ? `RELEASE ${name}` : "COMMIT");
  } catch (error) {
    if (nested) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
    } else if (db.isTransaction) {
      db.exec("ROLLBACK");
    }
    throw error;
  }
  publish?.();
  return result;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * An async callback returns a plain native promise; if it rejects later, that rejection would go unhandled and end
 * the process. Attach a no-op handler with the built-in then, which runs no code of the promise. Other thenables
 * are left alone.
 */
function silenceNativeRejection(value: PromiseLike<unknown>): void {
  if (
    types.isPromise(value) &&
    Object.getPrototypeOf(value) === Promise.prototype &&
    !Object.hasOwn(value, "then") &&
    !Object.hasOwn(value, "constructor")
  ) {
    Promise.prototype.then.call(value, undefined, () => undefined);
  }
}

let savepointCounter = 0;

interface Scope {
  ended: boolean;
}

/** The transaction scope of the running code; await and timers carry it along. */
const scopes = new AsyncLocalStorage<Scope>();

function checkScope(): void {
  if (scopes.getStore()?.ended === true) {
    throw new Error("database access after its transaction ended (an await or timer inside transaction()); refused");
  }
}

/**
 * Wraps a connection so that every method call (close() and the other lifecycle methods included), every
 * statement it prepares and every iterator or session those return first checks the transaction scope. Getters
 * (isTransaction, isOpen) pass through.
 */
function guarded<T extends object>(target: T): T {
  const wrappers = new Map<PropertyKey, unknown>();
  const proxy: T = new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== "function") return value;
      let wrapper = wrappers.get(property);
      if (wrapper === undefined) {
        wrapper = (...args: unknown[]) => {
          checkScope();
          const result: unknown = Reflect.apply(value, object, args);
          if (result === object) return proxy;
          return needsGuard(result) ? guarded(result) : result;
        };
        wrappers.set(property, wrapper);
      }
      return wrapper;
    },
  });
  return proxy;
}

/**
 * Statements, iterators, sessions and other handles (class instances) can run SQL later. Rows, plain results and
 * binary values (a changeset, a blob) cannot, and are returned untouched.
 */
function needsGuard(value: unknown): value is object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype !== null && prototype !== Object.prototype;
}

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
