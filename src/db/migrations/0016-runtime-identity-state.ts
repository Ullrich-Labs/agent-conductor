export const sql = `ALTER TABLE host ADD COLUMN runtime_identity_state TEXT
  CHECK (runtime_identity_state IN ('unpaired', 'paired', 'mismatch'));`;
