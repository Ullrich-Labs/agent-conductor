export const sql = `
ALTER TABLE run ADD COLUMN report_id TEXT
  CHECK (report_id IS NULL OR length(report_id) = 36);
ALTER TABLE run ADD COLUMN report_hash BLOB
  CHECK ((report_id IS NULL AND report_hash IS NULL)
    OR (report_id IS NOT NULL AND result IS NOT NULL AND length(report_hash) IS 32));
CREATE UNIQUE INDEX run_report_id ON run (report_id) WHERE report_id IS NOT NULL;

CREATE TRIGGER run_report_immutable BEFORE UPDATE OF report_id, report_hash, result ON run
WHEN OLD.report_id IS NOT NULL
  AND (NEW.report_id IS NOT OLD.report_id OR NEW.report_hash IS NOT OLD.report_hash OR NEW.result IS NOT OLD.result)
BEGIN
  SELECT RAISE(ABORT, 'run report is immutable');
END;
`;
