export const sql = `
ALTER TABLE card ADD COLUMN publication_run_id INTEGER REFERENCES run(id);
ALTER TABLE card ADD COLUMN publication_deadline_at INTEGER
  CHECK (publication_deadline_at IS NULL OR publication_run_id IS NOT NULL);
CREATE INDEX card_publication_deadline ON card(publication_deadline_at)
  WHERE publication_deadline_at IS NOT NULL;

ALTER TABLE card ADD COLUMN owner_held INTEGER NOT NULL DEFAULT 0 CHECK (owner_held IN (0, 1));
UPDATE card SET owner_held = 1
  WHERE (hold = 'blocked' AND hold_reason = 'held by the owner')
     OR (hold = 'owner' AND EXISTS (
       SELECT 1 FROM needs_owner WHERE card_id = card.id AND resolved_at IS NOT NULL
         AND resolution IN ('hold', 'cancel_hold')
     ));

CREATE TRIGGER card_publication_matches_run
BEFORE UPDATE OF publication_run_id, publication_deadline_at, stage, id ON card
WHEN NEW.publication_run_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM run WHERE id = NEW.publication_run_id AND card_id = NEW.id AND state = 'succeeded'
    AND ((kind = 'fix' AND NEW.stage = 'fix') OR (kind = 'work' AND NEW.stage = 'working'))
)
BEGIN
  SELECT RAISE(ABORT, 'publication wait must match a succeeded run of the card in its current stage');
END;

-- A new card cannot yet have a run belonging to it.
CREATE TRIGGER card_no_publication_on_insert
BEFORE INSERT ON card WHEN NEW.publication_run_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a new card has no publication run');
END;

${["INSERT", "UPDATE OF hold, hold_reason, owner_held"].map((operation, index) => `
CREATE TRIGGER card_owner_hold_consistent_${index}
BEFORE ${operation} ON card
WHEN (NEW.hold = 'none' AND NEW.owner_held = 1)
  OR (NEW.hold = 'blocked' AND NEW.owner_held <> (NEW.hold_reason IS 'held by the owner'))
  OR (NEW.hold <> 'blocked' AND NEW.hold_reason IS 'held by the owner')
BEGIN
  SELECT RAISE(ABORT, 'explicit owner hold has inconsistent display state');
END;
`).join("")}
`;
