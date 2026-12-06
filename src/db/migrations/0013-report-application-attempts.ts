export const sql = `
ALTER TABLE run ADD COLUMN report_apply_failures INTEGER NOT NULL DEFAULT 0
  CHECK (report_apply_failures >= 0 AND (report_apply_failures = 0 OR report_id IS NOT NULL));
`;
