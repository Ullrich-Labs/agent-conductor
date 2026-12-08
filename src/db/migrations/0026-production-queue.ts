const dispatchGuards = ["queue_preparation", "queue_check_dispatch"].map((table) => `
CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table}: rows are never deleted or replaced'); END;
CREATE TRIGGER ${table}_no_reused_id BEFORE INSERT ON ${table}
WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM ${table} WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, '${table}: rows are never deleted or replaced'); END;
CREATE TRIGGER ${table}_fixed_id BEFORE UPDATE OF id ON ${table}
WHEN NEW.id IS NOT OLD.id
BEGIN SELECT RAISE(ABORT, '${table}: rows are never deleted or replaced'); END;`).join("\n");

export const sql = `
ALTER TABLE gate_attempt ADD COLUMN queue_head INTEGER NOT NULL DEFAULT 0
  CHECK (queue_head IN (0, 1) AND (queue_head = 0 OR candidate_sha = head_sha));

CREATE TRIGGER gate_attempt_queue_head_fixed BEFORE UPDATE OF queue_head ON gate_attempt
WHEN NEW.queue_head IS NOT OLD.queue_head
BEGIN SELECT RAISE(ABORT, 'queue gate purpose is fixed'); END;

CREATE TRIGGER merge_intent_no_queue_head BEFORE INSERT ON merge_intent
WHEN EXISTS (SELECT 1 FROM gate_attempt WHERE id = NEW.gate_attempt_id AND queue_head = 1)
BEGIN SELECT RAISE(ABORT, 'the queue head gate cannot release a merge'); END;

CREATE TABLE queue_preparation (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  public_id TEXT NOT NULL UNIQUE REFERENCES queue_public_correlation(public_id),
  repo TEXT NOT NULL,
  repository_id INTEGER NOT NULL CHECK (repository_id > 0),
  app_id INTEGER NOT NULL CHECK (app_id > 0),
  installation_id INTEGER NOT NULL CHECK (installation_id > 0),
  check_name TEXT NOT NULL,
  pull_id TEXT NOT NULL,
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  head_sha TEXT NOT NULL,
  target_branch TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  entry_id TEXT,
  settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0, 1))
) STRICT;

CREATE UNIQUE INDEX queue_one_preparing_repository ON queue_preparation(repository_id) WHERE settled = 0;
CREATE UNIQUE INDEX queue_one_preparing_project ON queue_preparation(repo) WHERE settled = 0;

CREATE TRIGGER queue_preparation_fixed BEFORE UPDATE ON queue_preparation
WHEN OLD.public_id IS NOT NEW.public_id OR OLD.repo IS NOT NEW.repo OR OLD.repository_id IS NOT NEW.repository_id
  OR OLD.app_id IS NOT NEW.app_id OR OLD.installation_id IS NOT NEW.installation_id OR OLD.check_name IS NOT NEW.check_name
  OR OLD.pull_id IS NOT NEW.pull_id
  OR OLD.pr_number IS NOT NEW.pr_number OR OLD.head_sha IS NOT NEW.head_sha OR OLD.target_branch IS NOT NEW.target_branch
  OR OLD.base_sha IS NOT NEW.base_sha OR OLD.settled = 1 OR (OLD.entry_id IS NOT NULL AND OLD.entry_id IS NOT NEW.entry_id)
BEGIN SELECT RAISE(ABORT, 'queue preparation is fixed after dispatch'); END;

CREATE TABLE queue_check_dispatch (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  public_id TEXT NOT NULL UNIQUE REFERENCES queue_public_correlation(public_id)
) STRICT;

CREATE TRIGGER queue_check_dispatch_no_update BEFORE UPDATE ON queue_check_dispatch
BEGIN SELECT RAISE(ABORT, 'queue check dispatch evidence is append-only'); END;

${dispatchGuards}
`;
