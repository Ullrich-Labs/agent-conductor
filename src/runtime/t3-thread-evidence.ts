import type { DatabaseSync } from "node:sqlite";
import { transaction } from "../db/connection.ts";
import type { RuntimeHealth } from "./runtime.ts";

export type ThreadAbsence = "missing" | "archived";
const REQUIRED_STATUS_READS = 2;
const WINDOW_INTERVALS = REQUIRED_STATUS_READS + 1;

interface AbsenceRow {
  kind: ThreadAbsence;
  first_at: number | null;
  last_at: number;
  interval_ms: number;
  paired_at: number | null;
  confirmed_at: number | null;
}

/** One store per runtime host. Status checks contribute absence evidence; other reads can only clear it. */
export class T3ThreadEvidence {
  readonly #store: DatabaseSync;

  constructor(store: DatabaseSync) {
    this.#store = store;
    const installed = store.prepare("SELECT 1 FROM sqlite_schema WHERE name = 't3_bridge_thread_absence'").get();
    store.exec(`CREATE TABLE IF NOT EXISTS t3_bridge_thread_absence (
      thread_id TEXT PRIMARY KEY, kind TEXT NOT NULL, first_at INTEGER, last_at INTEGER NOT NULL,
      interval_ms INTEGER NOT NULL, paired_at INTEGER, confirmed_at INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS t3_bridge_host_evidence (
      id INTEGER PRIMARY KEY CHECK (id = 1), healthy_at INTEGER, warned INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    INSERT OR IGNORE INTO t3_bridge_host_evidence (id) VALUES (1)`);
    const columns = store.prepare("PRAGMA table_info(t3_bridge_host_evidence)").all();
    if (!columns.some(({ name }) => name === "identity")) {
      store.exec(`ALTER TABLE t3_bridge_host_evidence ADD COLUMN identity TEXT;
        ALTER TABLE t3_bridge_host_evidence ADD COLUMN identity_changed INTEGER NOT NULL DEFAULT 0;
        DELETE FROM t3_bridge_thread_absence`);
    }
    if (!installed || !columns.some(({ name }) => name === "identity")) {
      // Earlier synthetic tombstones lack host and thread evidence. Native terminal observations still stand.
      store.exec(`UPDATE t3_bridge_launch SET terminal_run = NULL, terminal_phase = NULL
        WHERE terminal_run = 'gone:' || reference`);
    }
    if (!columns.some(({ name }) => name === "identity_confirmed")) {
      store.exec(`ALTER TABLE t3_bridge_host_evidence ADD COLUMN identity_confirmed INTEGER NOT NULL DEFAULT 0;
        UPDATE t3_bridge_host_evidence SET identity_confirmed = 1 WHERE identity IS NOT NULL`);
    }
  }

  /** Called inside the same write transaction that will record the terminal run. */
  absent(threadId: string, kind: ThreadAbsence, intervalMs: number, now: number, identityVerified: boolean): boolean {
    const current = this.#store.prepare("SELECT * FROM t3_bridge_thread_absence WHERE thread_id = ?").get(threadId) as AbsenceRow | undefined;
    const elapsed = now - (current?.first_at ?? now);
    const confirmed = current?.kind === kind && current.interval_ms === intervalMs && current.confirmed_at !== null &&
      current.paired_at !== null && now >= current.confirmed_at && now - current.paired_at <= WINDOW_INTERVALS * intervalMs;
    if (confirmed && identityVerified) {
      this.#touch(threadId, now);
      if (!this.#multipleMissing(now)) return true;
      this.#invalidatePairs();
      return false;
    }
    if (current?.kind !== kind || current.first_at === null || intervalMs !== current.interval_ms ||
      elapsed < 0 || elapsed > WINDOW_INTERVALS * intervalMs) {
      this.#store.prepare(`INSERT INTO t3_bridge_thread_absence (thread_id, kind, first_at, last_at, interval_ms)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET kind = excluded.kind, first_at = excluded.first_at,
        last_at = excluded.last_at, interval_ms = excluded.interval_ms, paired_at = NULL, confirmed_at = NULL`)
        .run(threadId, kind, now, now, intervalMs);
      return false;
    }
    this.#touch(threadId, now);
    if (this.#multipleMissing(now)) {
      this.#invalidatePairs();
      return false;
    }
    const row = this.#store.prepare("SELECT healthy_at FROM t3_bridge_host_evidence WHERE id = 1").get()!;
    const healthyAt = row.healthy_at as number | null;
    if (identityVerified && current.paired_at === null && elapsed >= intervalMs && healthyAt !== null &&
      healthyAt > current.first_at && healthyAt < now) {
      this.#store.prepare("UPDATE t3_bridge_thread_absence SET paired_at = ? WHERE thread_id = ?").run(now, threadId);
    }
    return false;
  }

  #touch(threadId: string, now: number): void {
    this.#store.prepare("UPDATE t3_bridge_thread_absence SET last_at = ? WHERE thread_id = ?").run(now, threadId);
  }

  get identity(): string | null {
    const row = this.#store.prepare("SELECT identity FROM t3_bridge_host_evidence WHERE id = 1 AND identity_confirmed = 1").get();
    return typeof row?.identity === "string" ? row.identity : null;
  }

  get warning(): RuntimeHealth["warning"] {
    const row = this.#store.prepare("SELECT warned, identity_changed FROM t3_bridge_host_evidence WHERE id = 1").get()!;
    return row.identity_changed ? "identity_changed" : row.warned ? "missing_threads" : undefined;
  }

  verifyIdentity(identity: string): boolean {
    const { matches, changed } = transaction(this.#store, () => {
      const pinned = this.identity;
      if (pinned === null) return { matches: false, changed: false };
      const matches = pinned === identity;
      const changed = this.#store.prepare("UPDATE t3_bridge_host_evidence SET identity_changed = ? WHERE id = 1 AND identity_changed <> ?")
        .run(Number(!matches), Number(!matches)).changes;
      if (!matches) this.#invalidatePairs();
      return { matches, changed: Boolean(changed) };
    });
    if (!matches && changed) console.error("T3 Code environment identity changed. Termination remains unconfirmed.");
    return matches;
  }

  /** Mirror a committed app pin and discard evidence collected under the previous identity. */
  useCommittedIdentity(identity: string): void {
    transaction(this.#store, () => {
      if (this.identity !== identity) {
        this.#invalidatePairs();
        this.#store.exec(`DELETE FROM t3_bridge_thread_absence;
          UPDATE t3_bridge_launch SET terminal_run = NULL, terminal_phase = NULL
          WHERE terminal_run = 'gone:' || reference`);
      }
      this.#store.prepare(`UPDATE t3_bridge_host_evidence
        SET identity = ?, identity_confirmed = 1, identity_changed = 0 WHERE id = 1`).run(identity);
    });
  }

  healthyThread(threadId: string, now: number): void {
    transaction(this.#store, () => {
      this.#store.prepare("DELETE FROM t3_bridge_thread_absence WHERE thread_id = ?").run(threadId);
      if (this.#multipleMissing(now)) this.#invalidatePairs();
      else this.#recordHealthy(now);
    });
  }

  hostHealth(available: boolean, now: number, identityVerified: boolean): boolean {
    const { multipleMissing, changed } = transaction(this.#store, () => {
      this.#store.prepare("DELETE FROM t3_bridge_thread_absence WHERE last_at < ? - interval_ms * ?").run(now, WINDOW_INTERVALS);
      const multipleMissing = this.#multipleMissing(now);
      const changed = this.#store.prepare("UPDATE t3_bridge_host_evidence SET warned = ? WHERE id = 1 AND warned <> ?")
        .run(Number(multipleMissing), Number(multipleMissing)).changes;
      if (!available || multipleMissing || !identityVerified) this.#invalidatePairs();
      else {
        this.#recordHealthy(now);
        // Assess the whole status sweep before consuming a pair.
        this.#store.prepare(`UPDATE t3_bridge_thread_absence SET confirmed_at = ?
          WHERE confirmed_at IS NULL AND paired_at <= ? AND first_at >= ? - interval_ms * ?`)
          .run(now, now, now, WINDOW_INTERVALS);
      }
      return { multipleMissing, changed };
    });
    if (multipleMissing && changed) console.error("T3 Code returned missing threads across this host. Termination remains unconfirmed.");
    return available && !multipleMissing && (this.identity === null || identityVerified) && this.warning !== "identity_changed";
  }

  #multipleMissing(now: number): boolean {
    return this.#store.prepare(`SELECT 1 FROM t3_bridge_thread_absence
      WHERE kind = 'missing' AND last_at <= ? AND last_at >= ? - interval_ms LIMIT 1 OFFSET 1`).get(now, now) !== undefined;
  }

  #invalidatePairs(): void {
    this.#store.exec(`UPDATE t3_bridge_host_evidence SET healthy_at = NULL WHERE id = 1;
      UPDATE t3_bridge_thread_absence SET first_at = NULL, paired_at = NULL, confirmed_at = NULL
      WHERE first_at IS NOT NULL`);
  }

  #recordHealthy(now: number): void {
    this.#store.prepare("UPDATE t3_bridge_host_evidence SET healthy_at = ? WHERE id = 1").run(now);
  }
}
