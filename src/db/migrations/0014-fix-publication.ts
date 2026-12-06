export const sql = `
ALTER TABLE card ADD COLUMN fix_publication_run_id INTEGER REFERENCES run(id);
ALTER TABLE card ADD COLUMN fix_publication_deadline_at INTEGER
  CHECK (fix_publication_deadline_at IS NULL OR fix_publication_run_id IS NOT NULL);
CREATE INDEX card_fix_publication_deadline ON card(fix_publication_deadline_at)
  WHERE fix_publication_deadline_at IS NOT NULL;

ALTER TABLE card ADD COLUMN owner_held INTEGER NOT NULL DEFAULT 0 CHECK (owner_held IN (0, 1));
UPDATE card SET owner_held = 1
  WHERE hold = 'blocked' AND hold_reason = 'held by the owner'
     OR hold = 'owner' AND EXISTS (
       SELECT 1 FROM needs_owner WHERE card_id = card.id AND resolved_at IS NOT NULL
         AND resolution IN ('hold', 'cancel_hold')
     );
`;
