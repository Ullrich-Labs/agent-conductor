export const sql = `
ALTER TABLE host ADD COLUMN runtime_identity_fingerprint TEXT CHECK (length(runtime_identity_fingerprint) = 64);
`;
