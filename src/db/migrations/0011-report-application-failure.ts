export const sql = `
ALTER TABLE run ADD COLUMN report_failed_at INTEGER
  CHECK (report_failed_at IS NULL OR (report_id IS NOT NULL AND report_applied_at IS NULL));

DROP INDEX run_pending_report;
CREATE INDEX run_pending_report ON run (id)
  WHERE report_id IS NOT NULL AND report_applied_at IS NULL AND report_failed_at IS NULL;

CREATE TRIGGER run_report_failure_once BEFORE UPDATE OF report_failed_at ON run
WHEN OLD.report_failed_at IS NOT NULL AND NEW.report_failed_at IS NOT OLD.report_failed_at
BEGIN
  SELECT RAISE(ABORT, 'run report application failure is immutable');
END;
`;
