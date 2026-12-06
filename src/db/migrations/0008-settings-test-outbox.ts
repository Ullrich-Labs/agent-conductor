// Extend the existing queue with an explicit action for integration checks.
export const sql = `
-- A check must distinguish key replacements made within the same clock millisecond.
ALTER TABLE secret ADD COLUMN replacement_revision INTEGER NOT NULL DEFAULT 1 CHECK (replacement_revision >= 1);

ALTER TABLE outbox RENAME TO outbox_before_settings_test;
DROP INDEX outbox_dedupe;
DROP INDEX outbox_due;
CREATE TABLE outbox (
  id              INTEGER PRIMARY KEY CHECK (id > 0),
  kind            TEXT    NOT NULL CHECK (kind IN ('launch', 'send', 'cancel', 'alert', 'comment', 'label', 'merge', 'settings_test')),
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
  CHECK (state <> 'sent' OR sent_at IS NOT NULL)
) STRICT;

-- Rule 15: an outside action is recorded once.
CREATE UNIQUE INDEX outbox_dedupe ON outbox (dedupe_key);
CREATE INDEX outbox_due ON outbox (state, next_attempt_at);
CREATE INDEX outbox_settings_test ON outbox (
  json_extract(payload, '$.target'), json_extract(payload, '$.id'), id DESC
) WHERE kind = 'settings_test';

INSERT INTO outbox SELECT * FROM outbox_before_settings_test;
DROP TABLE outbox_before_settings_test;

CREATE TRIGGER outbox_no_delete BEFORE DELETE ON outbox
BEGIN SELECT RAISE(ABORT, 'outbox: rows are never deleted or replaced'); END;
CREATE TRIGGER outbox_no_reused_id BEFORE INSERT ON outbox
WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM outbox WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'outbox: rows are never deleted or replaced'); END;
`;
