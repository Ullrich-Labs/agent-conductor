// Engine state the loop reads instead of the log (data-model.md rules 21-23; engine.md section 9, E4, E9, E14):
// a waived dependency, the run a "needs you" entry is about, and the observations already consumed for a run.

export const sql = `
-- Rule 21: the owner waived this dependency ("remove the dependency"); it no longer blocks the card. Set once.
ALTER TABLE card_dependency ADD COLUMN waived_at INTEGER CHECK (waived_at IS NULL OR waived_at >= created_at);

CREATE TRIGGER card_dependency_waive_once
BEFORE UPDATE OF waived_at ON card_dependency
WHEN OLD.waived_at IS NOT NULL AND NEW.waived_at IS NOT OLD.waived_at
BEGIN
  SELECT RAISE(ABORT, 'a waived dependency stays waived');
END;

-- Rule 22: the run an entry is about (the failed, overdue or last try); an owner grant counts for that run's kind
-- in that run's step only. Fixed when the entry opens.
ALTER TABLE needs_owner ADD COLUMN run_id INTEGER REFERENCES run (id);

CREATE TRIGGER needs_owner_run_same_card
BEFORE INSERT ON needs_owner
WHEN NEW.run_id IS NOT NULL
  AND (NEW.card_id IS NULL OR NOT EXISTS (SELECT 1 FROM run WHERE id = NEW.run_id AND card_id = NEW.card_id))
BEGIN
  SELECT RAISE(ABORT, 'an entry names a run of its own card');
END;

CREATE TRIGGER needs_owner_run_fixed
BEFORE UPDATE OF run_id ON needs_owner
WHEN NEW.run_id IS NOT OLD.run_id
BEGIN
  SELECT RAISE(ABORT, 'an entry keeps its run');
END;

-- Rule 23: every observation of a run the engine consumed, so a replayed older one changes nothing.
CREATE TABLE run_observation (
  id             INTEGER PRIMARY KEY CHECK (id > 0),
  run_id         INTEGER NOT NULL REFERENCES run (id),
  observation_id TEXT    NOT NULL CHECK (observation_id <> ''),
  created_at     INTEGER NOT NULL,
  UNIQUE (run_id, observation_id)
) STRICT;

CREATE TRIGGER run_observation_no_update BEFORE UPDATE ON run_observation
BEGIN SELECT RAISE(ABORT, 'run_observation is append-only'); END;
CREATE TRIGGER run_observation_no_delete BEFORE DELETE ON run_observation
BEGIN SELECT RAISE(ABORT, 'run_observation: rows are never deleted or replaced'); END;
CREATE TRIGGER run_observation_no_reused_id BEFORE INSERT ON run_observation
WHEN NEW.id > 0 AND EXISTS (SELECT 1 FROM run_observation WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'run_observation: rows are never deleted or replaced'); END;
`;
