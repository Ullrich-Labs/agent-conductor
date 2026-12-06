export const sql = `
ALTER TABLE user ADD COLUMN role TEXT NOT NULL DEFAULT 'viewer'
  CHECK (role IN ('viewer', 'operator', 'admin'));
ALTER TABLE user ADD COLUMN role_version INTEGER NOT NULL DEFAULT 1 CHECK (role_version >= 1);
-- Existing users are historical actors. They have no password and cannot sign in.
ALTER TABLE user ADD COLUMN password_hash TEXT;

CREATE TABLE session (
  token_hash BLOB PRIMARY KEY CHECK (length(token_hash) = 32),
  user_id INTEGER NOT NULL REFERENCES user (id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at)
) STRICT, WITHOUT ROWID;
CREATE INDEX session_expiry ON session (expires_at);

CREATE TRIGGER user_role_revision AFTER UPDATE OF role ON user
WHEN NEW.role <> OLD.role
BEGIN
  UPDATE user SET role_version = OLD.role_version + 1 WHERE id = NEW.id;
END;
`;
