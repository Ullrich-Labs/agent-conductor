export const sql = `
CREATE TABLE queue_public_correlation (
  repository_id INTEGER NOT NULL CHECK (repository_id > 0),
  operation TEXT NOT NULL CHECK (operation IN ('enqueue', 'check')),
  intent_digest TEXT NOT NULL CHECK (length(intent_digest) = 64),
  public_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY (repository_id, operation, intent_digest)
) STRICT, WITHOUT ROWID;
`;
