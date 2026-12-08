export const sql = `
CREATE TABLE queue_public_correlation (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  repository_id INTEGER NOT NULL CHECK (repository_id > 0),
  operation TEXT NOT NULL CHECK (operation IN ('enqueue', 'check')),
  intent_digest TEXT NOT NULL CHECK (length(intent_digest) = 64),
  public_id TEXT NOT NULL UNIQUE,
  UNIQUE (repository_id, operation, intent_digest)
) STRICT;

CREATE TRIGGER queue_public_correlation_no_delete BEFORE DELETE ON queue_public_correlation
BEGIN SELECT RAISE(ABORT, 'queue_public_correlation: rows are never deleted or replaced'); END;
CREATE TRIGGER queue_public_correlation_no_reused_id BEFORE INSERT ON queue_public_correlation
WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM queue_public_correlation WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'queue_public_correlation: rows are never deleted or replaced'); END;
CREATE TRIGGER queue_public_correlation_no_update BEFORE UPDATE ON queue_public_correlation
BEGIN SELECT RAISE(ABORT, 'queue_public_correlation: rows are append-only'); END;
`;
