/** One renewable owner for the loop and its outbox sender. */
export const sql = `
  CREATE TABLE engine_loop_owner (
    id         INTEGER PRIMARY KEY CHECK (id > 0) CHECK (id = 1),
    owner_id   TEXT,
    expires_at INTEGER NOT NULL
  ) STRICT;
  INSERT INTO engine_loop_owner (id, owner_id, expires_at) VALUES (1, NULL, 0);

  CREATE TRIGGER engine_loop_owner_no_delete BEFORE DELETE ON engine_loop_owner
  BEGIN SELECT RAISE(ABORT, 'engine_loop_owner: rows are never deleted or replaced'); END;
  CREATE TRIGGER engine_loop_owner_no_reused_id BEFORE INSERT ON engine_loop_owner
  WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM engine_loop_owner WHERE id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'engine_loop_owner: rows are never deleted or replaced'); END;

  ALTER TABLE outbox ADD COLUMN lookup_attempts INTEGER NOT NULL DEFAULT 0 CHECK (lookup_attempts >= 0);
`;
