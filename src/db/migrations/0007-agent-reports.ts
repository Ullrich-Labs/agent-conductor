export const sql = `
ALTER TABLE run ADD COLUMN report_id TEXT
  CHECK (report_id IS NULL OR length(report_id) = 36);
ALTER TABLE run ADD COLUMN late_report_result TEXT
  CHECK (late_report_result IS NULL OR json_valid(late_report_result));
ALTER TABLE run ADD COLUMN report_hash BLOB
  CHECK ((report_id IS NULL AND report_hash IS NULL AND late_report_result IS NULL)
    OR (report_id IS NOT NULL AND coalesce(late_report_result, result) IS NOT NULL AND length(report_hash) IS 32));
ALTER TABLE run ADD COLUMN report_applied_at INTEGER
  CHECK (report_applied_at IS NULL OR report_id IS NOT NULL);
CREATE UNIQUE INDEX run_report_id ON run (report_id) WHERE report_id IS NOT NULL;
CREATE INDEX run_pending_report ON run (id) WHERE report_id IS NOT NULL AND report_applied_at IS NULL;

CREATE TRIGGER run_report_immutable BEFORE UPDATE OF report_id, report_hash, result, late_report_result ON run
WHEN OLD.report_id IS NOT NULL
  AND (NEW.report_id IS NOT OLD.report_id OR NEW.report_hash IS NOT OLD.report_hash
    OR NEW.result IS NOT OLD.result OR NEW.late_report_result IS NOT OLD.late_report_result)
BEGIN
  SELECT RAISE(ABORT, 'run report is immutable');
END;

CREATE TRIGGER run_report_applied_once BEFORE UPDATE OF report_applied_at ON run
WHEN OLD.report_applied_at IS NOT NULL AND NEW.report_applied_at IS NOT OLD.report_applied_at
BEGIN
  SELECT RAISE(ABORT, 'run report consumption is immutable');
END;
`;
