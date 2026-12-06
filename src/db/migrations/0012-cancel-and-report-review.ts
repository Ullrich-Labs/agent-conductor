export const sql = `
ALTER TABLE host ADD COLUMN cancel_confirmation TEXT
  CHECK (cancel_confirmation IN ('configured', 'unchecked'));

DROP INDEX needs_owner_open_card;
CREATE UNIQUE INDEX needs_owner_open_card ON needs_owner (card_id, kind)
  WHERE resolved_at IS NULL AND card_id IS NOT NULL AND kind <> 'report_application_failed';
CREATE UNIQUE INDEX needs_owner_report_failure ON needs_owner (run_id)
  WHERE kind = 'report_application_failed';
`;
