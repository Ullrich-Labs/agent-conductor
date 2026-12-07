/** Give each GitHub artifact its own durable delivery and lookup state. */
export const sql = `
CREATE TABLE outbox_with_reviews (
  id              INTEGER PRIMARY KEY CHECK (id > 0),
  kind            TEXT    NOT NULL CHECK (kind IN ('launch', 'send', 'cancel', 'alert', 'comment', 'label', 'merge',
                            'settings_test', 'review_summary', 'review_approval')),
  dedupe_key      TEXT    NOT NULL CHECK (dedupe_key <> ''),
  payload         TEXT    NOT NULL CHECK (json_valid(payload)),
  state           TEXT    NOT NULL DEFAULT 'pending'
                  CHECK (state IN ('pending', 'sending', 'sent', 'unknown', 'failed', 'cancelled')),
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at INTEGER,
  run_id          INTEGER REFERENCES run (id),
  card_id         INTEGER REFERENCES card (id),
  sent_at         INTEGER,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  lookup_attempts INTEGER NOT NULL DEFAULT 0 CHECK (lookup_attempts >= 0),
  CHECK (state <> 'sent' OR sent_at IS NOT NULL)
) STRICT;

INSERT INTO outbox_with_reviews (
  id, kind, dedupe_key, payload, state, attempts, next_attempt_at, run_id, card_id, sent_at, last_error, created_at, lookup_attempts
) SELECT
  id, kind, dedupe_key, payload, state, attempts, next_attempt_at, run_id, card_id, sent_at, last_error, created_at, lookup_attempts
FROM outbox;

-- Keep the foreign key from needs_owner pointing to outbox throughout the rebuild.
DROP TABLE outbox;
ALTER TABLE outbox_with_reviews RENAME TO outbox;

CREATE UNIQUE INDEX outbox_dedupe ON outbox (dedupe_key);
CREATE INDEX outbox_due ON outbox (state, next_attempt_at);
CREATE INDEX outbox_settings_test ON outbox (
  json_extract(payload, '$.target'), json_extract(payload, '$.id'), id DESC
) WHERE kind = 'settings_test';
CREATE INDEX outbox_review_publications ON outbox (run_id) WHERE kind IN ('review_summary', 'review_approval');

CREATE TRIGGER outbox_no_delete BEFORE DELETE ON outbox
BEGIN SELECT RAISE(ABORT, 'outbox: rows are never deleted or replaced'); END;
CREATE TRIGGER outbox_no_reused_id BEFORE INSERT ON outbox
WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM outbox WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'outbox: rows are never deleted or replaced'); END;
`;
