// Shared fixtures for the database tests. Not a test file itself.

import { openDatabase, type Db } from "../../src/db/index.ts";

/** A migrated in-memory database. */
export function memoryDb(): Db {
  return openDatabase(":memory:");
}

/**
 * A migrated in-memory database with a few valid rows written by raw SQL:
 * user 1; projects 1 and 2; cards 1 and 2 (project 1) and 3 (project 2), each with an open stage interval;
 * host 1 with worker slots 1 and 2; batch 1 (project 1, running) and batch 2 (project 1, draft); run 1 (card 1,
 * reserved, holding slot 1); event 1.
 */
export function rawFixture(): Db {
  const db = memoryDb();
  db.exec(`
    INSERT INTO user (id, name, created_at) VALUES (1, 'owner', 0);
    INSERT INTO project (id, name, repo, created_at) VALUES (1, 'one', 'acme/one', 0), (2, 'two', 'acme/two', 0);
    INSERT INTO card (id, project_id, source_key, title, url, stage_since, created_at) VALUES
      (1, 1, '1', 'First', 'https://github.com/acme/one/issues/1', 0, 0),
      (2, 1, '2', 'Second', 'https://github.com/acme/one/issues/2', 0, 0),
      (3, 2, '1', 'Third', 'https://github.com/acme/one/issues/3', 0, 0);
    INSERT INTO stage_interval (card_id, stage, waiting_on, entered_at, created_at) VALUES
      (1, 'up_next', 'nothing', 0, 0), (2, 'up_next', 'nothing', 0, 0), (3, 'up_next', 'nothing', 0, 0);
    INSERT INTO host (id, name, created_at) VALUES (1, 'host-a', 0);
    INSERT INTO host_slot (id, host_id, role, slot_no, created_at) VALUES (1, 1, 'worker', 1, 0), (2, 1, 'worker', 2, 0);
    INSERT INTO batch (id, project_id, name, state, started_at, created_at) VALUES (1, 1, 'b1', 'running', 0, 0);
    INSERT INTO batch (id, project_id, name, created_at) VALUES (2, 1, 'b2', 0);
    INSERT INTO run (id, card_id, kind, attempt, launch_key, state, deadline_at, created_at)
      VALUES (1, 1, 'work', 1, 'key-1', 'reserved', 100, 0);
    INSERT INTO slot_lease (id, host_slot_id, run_id, acquired_at) VALUES (1, 1, 1, 0);
    INSERT INTO event (id, at, kind, actor) VALUES (1, 0, 'test', 'test');
  `);
  return db;
}

/** Deterministic random numbers (mulberry32). */
export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
