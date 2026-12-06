// The cursor and observations are current sync state. The event log is only for history.
export const sql = `
ALTER TABLE project ADD COLUMN task_cursor TEXT CHECK (task_cursor IS NULL OR json_valid(task_cursor));
ALTER TABLE project ADD COLUMN task_sync_revision INTEGER NOT NULL DEFAULT 0 CHECK (task_sync_revision >= 0);
ALTER TABLE card ADD COLUMN task_issue TEXT CHECK (task_issue IS NULL OR json_valid(task_issue));
ALTER TABLE card ADD COLUMN task_pull_request TEXT CHECK (task_pull_request IS NULL OR json_valid(task_pull_request));
`;
